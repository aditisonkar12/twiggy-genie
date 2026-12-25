'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import {
  PreferenceFields,
  type PreferenceValues,
  parseBudget,
} from '@/components/auth/preference-fields';
import { useCart } from '@/lib/cart/cart-context';
import { ApiError, api } from '@/lib/client/http';
import { useSession } from '@/lib/session/session-context';
import type { Address, Profile } from '@/lib/types';

function toValues(p: Profile): PreferenceValues {
  return {
    city: p.city,
    diet: p.diet,
    allergens: [...p.allergens],
    budget: p.budgetRupees ? p.budgetRupees.replace(/\.00$/, '') : '',
  };
}

/** PATCH /api/v1/users/me: name, city, diet, allergens, budget. Only changed fields are sent. */
function PreferencesForm() {
  const { profile, setProfile } = useSession();
  const cart = useCart();
  const [name, setName] = useState('');
  const [values, setValues] = useState<PreferenceValues | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (profile && values === null) {
      setValues(toValues(profile));
      setName(profile.name ?? '');
    }
  }, [profile, values]);

  if (!profile || !values) return <div className="skeleton" style={{ height: 260 }} />;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!profile || !values) return;
    const budget = parseBudget(values.budget);
    if (budget === 'invalid') {
      setErrors({
        budget:
          'Enter a positive amount in rupees (up to 2 decimals), or leave it empty to remove the budget.',
      });
      return;
    }
    setErrors({});
    const body: Record<string, unknown> = {};
    if ((name.trim() || null) !== profile.name) body.name = name.trim() || null;
    if (values.city !== profile.city) body.city = values.city;
    if (values.diet !== profile.diet) body.diet = values.diet;
    if ([...values.allergens].sort().join() !== [...profile.allergens].sort().join())
      body.allergens = values.allergens;
    const budgetPaise = typeof budget === 'number' ? Math.round(budget * 100) : null;
    if (budgetPaise !== profile.budgetPaise)
      body.budget = typeof budget === 'number' ? budget : null;
    if (Object.keys(body).length === 0) {
      setStatus({ kind: 'ok', text: 'Nothing to save.' });
      return;
    }
    setSaving(true);
    setStatus(null);
    try {
      const updated = await api<Profile>('users/me', { method: 'PATCH', body });
      setProfile(updated);
      setValues(toValues(updated));
      setName(updated.name ?? '');
      setStatus({
        kind: 'ok',
        text: 'Preferences saved. Genie uses them for every search, cart and order from now on.',
      });
      // Eligibility of cart items may have changed.
      void cart.refresh();
    } catch (err) {
      const e2 = err instanceof ApiError ? err : null;
      const v = e2?.violations[0]?.message;
      setStatus({
        kind: 'error',
        text: e2
          ? `${e2.message}${v && v !== e2.message ? ` ${v}` : ''}`
          : 'Could not save your preferences.',
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="card section" onSubmit={save} noValidate aria-label="Preferences">
      <div className="row-between">
        <h2>Preferences</h2>
        <span className="badge">
          {profile.accountType === 'evaluation'
            ? 'Evaluation user'
            : (profile.email ?? 'Registered')}
        </span>
      </div>
      <div className="field">
        <label htmlFor="profile-name">Name</label>
        <input
          id="profile-name"
          className="input"
          maxLength={100}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <PreferenceFields idPrefix="profile" value={values} onChange={setValues} errors={errors} />
      {status ? (
        <div
          className={`alert ${status.kind === 'ok' ? 'alert-success' : 'alert-error'} small`}
          role={status.kind === 'ok' ? 'status' : 'alert'}
        >
          {status.text}
        </div>
      ) : null}
      <button
        type="submit"
        className="btn btn-primary"
        style={{ alignSelf: 'flex-start' }}
        disabled={saving}
      >
        {saving ? 'Saving…' : 'Save preferences'}
      </button>
    </form>
  );
}

/**
 * Delivery addresses (/api/v1/users/me/addresses). Coordinates are required by
 * the API and never invented: the user types them or allows the browser's
 * location. The default address is where orders are delivered.
 */
function Addresses() {
  const cart = useCart();
  const [addresses, setAddresses] = useState<Address[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({
    label: '',
    addressText: '',
    latitude: '',
    longitude: '',
    isDefault: true,
  });
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [locating, setLocating] = useState(false);

  const load = useCallback(async () => {
    try {
      setAddresses((await api<{ addresses: Address[] }>('users/me/addresses')).addresses);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load your addresses.');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
      void cart.refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The change failed.');
    } finally {
      setBusy(false);
    }
  }

  async function add(e: FormEvent) {
    e.preventDefault();
    const latitude = Number(form.latitude);
    const longitude = Number(form.longitude);
    if (!form.label.trim() || !form.addressText.trim())
      return setFormError('Enter a label and the address.');
    if (
      form.latitude.trim() === '' ||
      form.longitude.trim() === '' ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude)
    ) {
      return setFormError('Enter the latitude and longitude, or use your current location.');
    }
    setFormError(null);
    setBusy(true);
    try {
      await api<Address>('users/me/addresses', {
        method: 'POST',
        body: {
          label: form.label.trim(),
          addressText: form.addressText.trim(),
          latitude,
          longitude,
          isDefault: form.isDefault,
        },
      });
      setForm({ label: '', addressText: '', latitude: '', longitude: '', isDefault: true });
      await load();
      void cart.refresh();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : 'Could not add the address.');
    } finally {
      setBusy(false);
    }
  }

  function locate() {
    if (!navigator.geolocation) return setFormError('Location is not available in this browser.');
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setForm((f) => ({
          ...f,
          latitude: pos.coords.latitude.toFixed(6),
          longitude: pos.coords.longitude.toFixed(6),
        }));
        setLocating(false);
      },
      () => {
        setFormError('Could not get your location. Enter the coordinates instead.');
        setLocating(false);
      },
      { timeout: 10_000 },
    );
  }

  return (
    <section className="card section" aria-label="Delivery addresses">
      <h2>Delivery addresses</h2>
      {error ? (
        <div className="alert alert-error small" role="alert">
          {error}
        </div>
      ) : null}
      {addresses === null ? (
        <div className="skeleton" style={{ height: 60 }} />
      ) : addresses.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          No saved address. Orders are delivered to your city’s reference point until you add one.
        </p>
      ) : (
        <div>
          {addresses.map((a) => (
            <div key={a.id} className="address">
              <div style={{ minWidth: 0 }}>
                <div className="row">
                  <strong>{a.label}</strong>
                  {a.isDefault ? <span className="badge badge-green">Default</span> : null}
                </div>
                <div className="small muted">{a.addressText}</div>
              </div>
              <div className="row" style={{ flexWrap: 'nowrap' }}>
                {!a.isDefault ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() =>
                      void run(() => api(`users/me/addresses/${a.id}/default`, { method: 'POST' }))
                    }
                  >
                    Make default
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={busy}
                  aria-label={`Delete ${a.label}`}
                  onClick={() =>
                    void run(() => api(`users/me/addresses/${a.id}`, { method: 'DELETE' }))
                  }
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      <form
        onSubmit={add}
        noValidate
        style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
        aria-label="Add an address"
      >
        <h3 style={{ fontSize: 15 }}>Add an address</h3>
        <div className="form-row">
          <div className="field">
            <label htmlFor="addr-label">Label</label>
            <input
              id="addr-label"
              className="input"
              maxLength={50}
              placeholder="Home"
              value={form.label}
              onChange={(e) => setForm({ ...form, label: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="addr-text">Address</label>
            <input
              id="addr-text"
              className="input"
              maxLength={300}
              value={form.addressText}
              onChange={(e) => setForm({ ...form, addressText: e.target.value })}
            />
          </div>
        </div>
        <div className="form-row">
          <div className="field">
            <label htmlFor="addr-lat">Latitude</label>
            <input
              id="addr-lat"
              className="input"
              inputMode="decimal"
              value={form.latitude}
              onChange={(e) => setForm({ ...form, latitude: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="addr-lng">Longitude</label>
            <input
              id="addr-lng"
              className="input"
              inputMode="decimal"
              value={form.longitude}
              onChange={(e) => setForm({ ...form, longitude: e.target.value })}
            />
          </div>
        </div>
        <span className="hint">
          The address must be within 40 km of your city. Coordinates are never guessed.
        </span>
        <label className="row small" style={{ cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={form.isDefault}
            onChange={(e) => setForm({ ...form, isDefault: e.target.checked })}
          />{' '}
          Use as default delivery address
        </label>
        {formError ? (
          <div className="alert alert-error small" role="alert">
            {formError}
          </div>
        ) : null}
        <div className="row">
          <button type="button" className="btn" onClick={locate} disabled={locating || busy}>
            {locating ? 'Locating…' : 'Use my current location'}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Add address
          </button>
        </div>
      </form>
    </section>
  );
}

export function ProfilePage() {
  const { error } = useSession();
  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-head">
          <h1>Profile & preferences</h1>
        </div>
        {error ? (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        ) : null}
        <PreferencesForm />
        <Addresses />
      </div>
    </div>
  );
}
