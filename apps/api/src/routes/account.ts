import { CITY_REFERENCE_POINTS, haversineKm } from '@twiggy/commerce';
import { type Address, type Prisma, qualifiedTable, type User } from '@twiggy/database';
import {
  AddressCreateSchema,
  AddressUpdateSchema,
  type City,
  CitySchema,
  ProfileUpdateSchema,
  paiseToRupeeString,
} from '@twiggy/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../deps.js';
import { apiError, parseInput } from '../errors.js';
import { API_TRANSACTION_OPTIONS } from '../transactions.js';
import { allergensOrThrow } from './public.js';

/**
 * An address must lie within this distance of the user's city reference point.
 * The API never fabricates coordinates: they are required, and validated.
 */
export const MAX_ADDRESS_DISTANCE_KM = 40;

/** Safe profile fields. Never includes the user ID, password hash or token data. */
export function toProfile(user: User) {
  return {
    email: user.email,
    name: user.name,
    city: user.city,
    diet: user.diet,
    allergens: user.allergens,
    budgetPaise: user.defaultBudgetPaise,
    budgetRupees:
      user.defaultBudgetPaise === null ? null : paiseToRupeeString(user.defaultBudgetPaise),
    accountType: user.isEvaluationUser ? 'evaluation' : 'registered',
    createdAt: user.createdAt.toISOString(),
  };
}

export function toAddress(address: Address) {
  return {
    id: address.id,
    label: address.label,
    addressText: address.addressText,
    latitude: address.latitude,
    longitude: address.longitude,
    isDefault: address.isDefault,
    createdAt: address.createdAt.toISOString(),
  };
}

export function userId(request: FastifyRequest): string {
  if (!request.auth) throw apiError('UNAUTHORIZED', 'A valid bearer token is required.');
  return request.auth.userId;
}

function distanceFromCity(
  city: string,
  point: { latitude: number; longitude: number },
): number | null {
  const parsed = CitySchema.safeParse(city);
  if (!parsed.success) return null;
  return haversineKm(CITY_REFERENCE_POINTS[parsed.data as City], point);
}

function assertInCity(city: string, point: { latitude: number; longitude: number }): void {
  const km = distanceFromCity(city, point);
  if (km === null || km > MAX_ADDRESS_DISTANCE_KM) {
    throw apiError(
      'ADDRESS_OUTSIDE_CITY',
      `The address must be within ${MAX_ADDRESS_DISTANCE_KM} km of ${city}.`,
      {
        city,
        maxDistanceKm: MAX_ADDRESS_DISTANCE_KM,
        distanceKm: km === null ? null : Math.round(km * 10) / 10,
      },
    );
  }
}

const AddressIdParams = z.object({ addressId: z.uuid() });

export async function accountRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  const loadUser = async (request: FastifyRequest) => {
    const user = await deps.prisma.user.findUnique({ where: { id: userId(request) } });
    if (!user) throw apiError('UNAUTHORIZED', 'A valid bearer token is required.');
    return user;
  };

  /** Locks all of the user's address rows so default changes are serialised. */
  const lockAddresses = (tx: Prisma.TransactionClient, ownerId: string) =>
    tx.$queryRaw`SELECT id FROM ${qualifiedTable(deps.prisma, 'addresses')} WHERE user_id = ${ownerId}::uuid FOR UPDATE`;

  const findOwnedAddress = async (
    db: Prisma.TransactionClient | AppDeps['prisma'],
    ownerId: string,
    params: unknown,
  ) => {
    const parsed = AddressIdParams.safeParse(params);
    const address = parsed.success
      ? await db.address.findFirst({ where: { id: parsed.data.addressId, userId: ownerId } })
      : null;
    // Another user's address is reported exactly like a missing one.
    if (!address) throw apiError('ADDRESS_NOT_FOUND', 'That address does not exist.');
    return address;
  };

  app.get('/api/v1/users/me', async (request) => toProfile(await loadUser(request)));

  /**
   * PATCH /api/v1/users/me: name, city, diet, allergens, budget (rupees; null clears).
   * Restriction changes are enforced by the commerce layer: existing cart lines
   * are re-validated (flagged, never silently deleted) and outstanding previews
   * become stale (RESTRICTIONS_CHANGED).
   */
  app.patch('/api/v1/users/me', async (request) => {
    const body = parseInput(ProfileUpdateSchema, request.body);
    const user = await loadUser(request);
    const data: Prisma.UserUpdateInput = {};
    if (body.name !== undefined) data.name = body.name;
    if (body.diet !== undefined) data.diet = body.diet;
    if (body.allergens !== undefined) data.allergens = allergensOrThrow(body.allergens);
    if (body.budget !== undefined) data.defaultBudgetPaise = body.budget;
    if (body.city !== undefined && body.city !== user.city) {
      const defaultAddress = await deps.prisma.address.findFirst({
        where: { userId: user.id, isDefault: true },
      });
      const km = defaultAddress ? distanceFromCity(body.city, defaultAddress) : null;
      if (defaultAddress && (km === null || km > MAX_ADDRESS_DISTANCE_KM)) {
        throw apiError(
          'ADDRESS_CITY_CONFLICT',
          `Your default address is not in ${body.city}. Change or remove it before moving city.`,
          { addressId: defaultAddress.id },
        );
      }
      data.city = body.city;
    }
    const updated = await deps.prisma.user.update({ where: { id: user.id }, data });
    return toProfile(updated);
  });

  app.get('/api/v1/users/me/addresses', async (request) => {
    const addresses = await deps.prisma.address.findMany({
      where: { userId: userId(request) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return { addresses: addresses.map(toAddress) };
  });

  /** The first address becomes the default unless isDefault is false. */
  app.post('/api/v1/users/me/addresses', async (request, reply) => {
    const body = parseInput(AddressCreateSchema, request.body);
    const user = await loadUser(request);
    assertInCity(user.city, body);
    const created = await deps.prisma.$transaction(async (tx) => {
      await lockAddresses(tx, user.id);
      const count = await tx.address.count({ where: { userId: user.id } });
      const makeDefault = body.isDefault ?? count === 0;
      if (makeDefault)
        await tx.address.updateMany({ where: { userId: user.id }, data: { isDefault: false } });
      return tx.address.create({
        data: {
          userId: user.id,
          label: body.label,
          addressText: body.addressText,
          latitude: body.latitude,
          longitude: body.longitude,
          isDefault: makeDefault,
          createdAt: deps.now(),
        },
      });
    }, API_TRANSACTION_OPTIONS);
    return reply.code(201).send(toAddress(created));
  });

  app.patch('/api/v1/users/me/addresses/:addressId', async (request) => {
    const body = parseInput(AddressUpdateSchema, request.body);
    const user = await loadUser(request);
    const existing = await findOwnedAddress(deps.prisma, user.id, request.params);
    const point = {
      latitude: body.latitude ?? existing.latitude,
      longitude: body.longitude ?? existing.longitude,
    };
    if (body.latitude !== undefined) assertInCity(user.city, point);
    const updated = await deps.prisma.address.update({
      where: { id: existing.id },
      data: {
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.addressText !== undefined ? { addressText: body.addressText } : {}),
        ...(body.latitude !== undefined ? point : {}),
      },
    });
    return toAddress(updated);
  });

  /** Deleting the default leaves no default: deliveries fall back to the city reference point. */
  app.delete('/api/v1/users/me/addresses/:addressId', async (request, reply) => {
    const ownerId = userId(request);
    const existing = await findOwnedAddress(deps.prisma, ownerId, request.params);
    await deps.prisma.address.deleteMany({ where: { id: existing.id, userId: ownerId } });
    return reply.code(204).send();
  });

  app.post('/api/v1/users/me/addresses/:addressId/default', async (request) => {
    const ownerId = userId(request);
    const updated = await deps.prisma.$transaction(async (tx) => {
      await lockAddresses(tx, ownerId);
      const target = await findOwnedAddress(tx, ownerId, request.params);
      await tx.address.updateMany({
        where: { userId: ownerId, isDefault: true },
        data: { isDefault: false },
      });
      return tx.address.update({ where: { id: target.id }, data: { isDefault: true } });
    }, API_TRANSACTION_OPTIONS);
    return toAddress(updated);
  });
}
