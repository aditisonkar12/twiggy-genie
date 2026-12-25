/*
 * End-to-end acceptance scenarios (docs/AUDIT.md §14): a real browser (the
 * installed Google Chrome, via playwright-core) against the production web
 * build, the real API (+ MCP) and the real agent app with the scripted model,
 * on a throwaway database schema. Every scenario checks the UI AND the
 * backend state (queried directly with the user's own session token).
 *
 *   pnpm --filter @twiggy/web build && pnpm --filter @twiggy/web e2e
 *
 * Env: E2E_SCREENSHOTS=<dir> to save screenshots.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findWorkspaceRoot } from '@twiggy/config';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright-core';
import { API_URL, type Stack, startStack, WEB_URL } from './stack';

type Result = { name: string; status: 'pass' | 'fail'; checks: string[]; error?: string };
const results: Result[] = [];
const openPages: Page[] = [];
const consoleErrors: string[] = [];
const pageErrors: string[] = [];
const shots = process.env.E2E_SCREENSHOTS;
const runId = Date.now().toString(36);

function check(r: Result, cond: unknown, what: string): void {
  if (!cond) throw new Error(`check failed: ${what}`);
  r.checks.push(what);
}

async function scenario(name: string, body: (r: Result) => Promise<void>): Promise<void> {
  const r: Result = { name, status: 'pass', checks: [] };
  const t = Date.now();
  try {
    await body(r);
  } catch (error) {
    r.status = 'fail';
    r.error = error instanceof Error ? error.message.split('\n')[0] : String(error);
    if (shots) {
      for (const [i, p] of openPages.entries()) {
        if (!p.isClosed())
          await p
            .screenshot({ path: join(shots, `FAIL-${name.slice(0, 2).trim()}-${i}.png`) })
            .catch(() => undefined);
      }
    }
  }
  results.push(r);
  console.log(
    `${r.status === 'pass' ? 'PASS' : 'FAIL'} ${name} (${r.checks.length} checks, ${((Date.now() - t) / 1000).toFixed(1)}s)${r.error ? `\n     ${r.error}` : ''}`,
  );
}

// ---------- helpers ----------

interface User {
  context: BrowserContext;
  page: Page;
  email?: string;
  password?: string;
  requests: string[];
}

async function newUser(browser: Browser, viewport = { width: 1360, height: 900 }): Promise<User> {
  const context = await browser.newContext({ viewport, baseURL: WEB_URL });
  const page = await context.newPage();
  openPages.push(page);
  const requests: string[] = [];
  page.on('request', (req) => requests.push(`${req.method()} ${new URL(req.url()).pathname}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`${page.url()} :: ${msg.text()}`);
  });
  page.on('pageerror', (err) => pageErrors.push(`${page.url()} :: ${err.message}`));
  return { context, page, requests };
}

async function signup(
  u: User,
  prefs: { city: string; diet: string; allergens: string[]; name: string },
) {
  u.email = `e2e.${prefs.name.toLowerCase()}.${runId}@example.com`;
  u.password = 'e2e-password-123';
  await u.page.goto('/signup');
  await u.page.getByLabel('Name (optional)').fill(prefs.name);
  await u.page.getByLabel('Email').fill(u.email);
  await u.page.getByLabel('Password').fill(u.password);
  await u.page.getByLabel('City').selectOption(prefs.city);
  await u.page.getByLabel('Diet').selectOption(prefs.diet);
  for (const a of prefs.allergens) await u.page.getByLabel(a, { exact: true }).check();
  await u.page.getByRole('button', { name: 'Create account' }).click();
  await u.page.waitForURL(`${WEB_URL}/`);
  await u.page.getByText('What are you craving?').waitFor();
}

async function evalUser(u: User, city: string) {
  await u.page.goto('/login');
  await u.page.getByText('Try it without an account').click();
  await u.page.locator('#eval-city').selectOption(city);
  await u.page.getByRole('button', { name: 'Continue as evaluation user' }).click();
  await u.page.waitForURL(`${WEB_URL}/`);
  await u.page.getByText('What are you craving?').waitFor();
}

async function token(u: User): Promise<string> {
  const c = (await u.context.cookies()).find((x) => x.name === 'genie_session');
  if (!c) throw new Error('no session cookie');
  return c.value;
}

/** Direct backend read with the user's own token (verification only). */
async function backend<T>(u: User, path: string): Promise<{ status: number; body: T }> {
  const r = await fetch(`${API_URL}/api/v1/${path}`, {
    headers: { authorization: `Bearer ${await token(u)}` },
  });
  return { status: r.status, body: (await r.json().catch(() => null)) as T };
}

type CartBody = {
  items: { dishId: string; quantity: number }[];
  totalPaise: number;
  restaurant: { id: string } | null;
};
const cartOf = async (u: User) => (await backend<CartBody>(u, 'cart')).body;
const ordersOf = async (u: User) =>
  (
    await backend<{ orders: { orderId: string; totalPaise: number; status: string }[] }>(
      u,
      'orders',
    )
  ).body.orders;

/** Sends a chat message through the UI and waits until Genie's reply has finished. */
async function chat(u: User, text: string) {
  const before = await u.page.locator('.turn').count();
  const box = u.page.getByLabel('Message Genie');
  await box.fill(text);
  await box.press('Enter');
  await u.page.waitForFunction((n) => document.querySelectorAll('.turn').length > n, before);
  await waitIdle(u);
}

async function waitIdle(u: User) {
  await u.page.waitForFunction(
    () => {
      const turns = document.querySelectorAll('.turn');
      const last = turns[turns.length - 1];
      const s = last?.getAttribute('data-status');
      return s !== null && s !== 'sending' && s !== 'streaming';
    },
    undefined,
    { timeout: 90_000 },
  );
}

const lastTurn = (u: User) => u.page.locator('.turn').last();
const cartPanel = (u: User) => u.page.getByRole('complementary', { name: 'Cart' });

async function shot(u: User, name: string) {
  if (shots) await u.page.screenshot({ path: join(shots, `${name}.png`), fullPage: false });
}

async function waitCart(
  u: User,
  predicate: (c: CartBody) => boolean,
  what: string,
): Promise<CartBody> {
  for (let i = 0; i < 40; i++) {
    const c = await cartOf(u);
    if (predicate(c)) return c;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`backend cart never reached: ${what}`);
}

// ---------- dataset facts (read from the untouched dataset at runtime) ----------

const root = findWorkspaceRoot() ?? process.cwd();
type DatasetRestaurant = { id: string; city: string; is_open: boolean; description: string };
type DatasetDish = {
  id: string;
  restaurant_id: string;
  veg_type: string;
  allergens: string[];
  price: number;
};
const restaurants = JSON.parse(
  readFileSync(join(root, 'data/source/restaurants.json'), 'utf8'),
) as DatasetRestaurant[];
const dishes = JSON.parse(
  readFileSync(join(root, 'data/source/dishes.json'), 'utf8'),
) as DatasetDish[];
const R013 = restaurants.find((r) => r.id === 'R013');
// A veg dish of R013 (the evaluation user in scenario 5 has no allergens).
const R013_DISH = dishes.find((d) => d.restaurant_id === 'R013' && d.veg_type === 'veg');
const R041 = restaurants.find((r) => r.id === 'R041');

// ---------- scenarios ----------

async function main() {
  let stack: Stack | null = null;
  let browser: Browser | null = null;
  try {
    console.log(
      'Starting stack (throwaway schema, API + MCP, agent with scripted model, next start)…',
    );
    stack = await startStack();
    console.log(`Stack up on schema ${stack.schema}`);
    browser = await chromium.launch({ channel: 'chrome', headless: true });

    const a = await newUser(browser);
    const b = await newUser(browser);
    let conversationA2 = '';

    await scenario('0. Unauthenticated access is redirected to login', async (r) => {
      await a.page.goto('/orders');
      check(r, a.page.url().startsWith(`${WEB_URL}/login`), 'protected page redirects to /login');
      check(
        r,
        new URL(a.page.url()).searchParams.get('next') === '/orders',
        'redirect remembers the page',
      );
      const direct = await fetch(`${WEB_URL}/bff/api/cart`);
      check(r, direct.status === 401, 'BFF refuses API calls without a session (401)');
    });

    await scenario(
      '1. Normal ordering: signup -> preferences -> search -> menu -> add -> quantity -> preview -> confirm -> track',
      async (r) => {
        await signup(a, { name: 'Asha', city: 'Bengaluru', diet: 'veg', allergens: ['Peanut'] });
        check(r, (await token(a)).startsWith('tgt_'), 'session cookie set after signup');
        const cookie = (await a.context.cookies()).find((c) => c.name === 'genie_session');
        check(
          r,
          cookie?.httpOnly === true && cookie.sameSite === 'Strict',
          'session cookie is HttpOnly and SameSite=Strict',
        );
        check(
          r,
          (await a.page.evaluate(() => document.cookie)).includes('genie_session') === false,
          'page JavaScript cannot read the token',
        );
        check(
          r,
          (await a.page.evaluate(() => localStorage.length + sessionStorage.length)) === 0,
          'nothing stored in localStorage/sessionStorage',
        );

        // Preferences and delivery address.
        await a.page.goto('/profile');
        await a.page.getByLabel(/Default budget/).fill('1000');
        await a.page.getByRole('button', { name: 'Save preferences' }).click();
        await a.page.getByText(/Preferences saved/).waitFor();
        const me = await backend<{ budgetPaise: number; diet: string; allergens: string[] }>(
          a,
          'users/me',
        );
        check(
          r,
          me.body.budgetPaise === 100000 &&
            me.body.diet === 'veg' &&
            me.body.allergens.includes('peanut'),
          'profile saved in the backend',
        );
        await a.page.getByLabel('Label').fill('Home');
        await a.page.getByLabel('Address', { exact: true }).fill('MG Road, Bengaluru');
        await a.page.getByLabel('Latitude').fill('12.9756');
        await a.page.getByLabel('Longitude').fill('77.6050');
        await a.page.getByRole('button', { name: 'Add address' }).click();
        await a.page.getByText('Default', { exact: true }).waitFor();
        check(
          r,
          (await backend<{ addresses: { isDefault: boolean }[] }>(a, 'users/me/addresses')).body
            .addresses[0]?.isDefault === true,
          'default address saved',
        );
        await shot(a, '01-profile');

        // Discovery with live SSE.
        await a.page.getByRole('link', { name: '+ New chat' }).click();
        const sseSeen = a.page.waitForResponse(
          (res) =>
            res.url().includes('/bff/agent/conversations/') && res.url().endsWith('/messages'),
        );
        const box = a.page.getByLabel('Message Genie');
        await box.fill('Find me good vegetarian restaurants nearby');
        await box.press('Enter');
        const sse = await sseSeen;
        check(
          r,
          (sse.headers()['content-type'] ?? '').startsWith('text/event-stream'),
          'reply is streamed as text/event-stream through the BFF',
        );
        await a.page.locator('.typing').first().waitFor({ timeout: 10_000 });
        check(r, true, 'a thinking/working indicator is shown while Genie works');
        await waitIdle(a);
        check(
          r,
          await a.page.locator('[data-tool="search_restaurants"][data-status="ok"]').isVisible(),
          'tool activity: search_restaurants completed',
        );
        const cards = a.page.locator('article.rest-card');
        check(r, (await cards.count()) >= 1, 'restaurant cards rendered from the real tool data');
        check(r, a.page.url().includes('?c='), 'conversation id kept in the URL');
        await shot(a, '02-search');

        // Browse a menu from a card (the button asks Genie).
        const openCard = cards.filter({ has: a.page.getByText('Open now') }).first();
        await openCard.getByRole('button', { name: 'View menu' }).click();
        await waitIdle(a);
        const menu = lastTurn(a).getByRole('region', { name: /^Menu of / });
        await menu.waitFor();
        check(
          r,
          await lastTurn(a).locator('[data-tool="get_menu"][data-status="ok"]').isVisible(),
          'tool activity: get_menu completed',
        );
        const addButtons = menu.getByRole('button', { name: /^Add .* to cart$/ });
        const enabled = addButtons.and(a.page.locator(':enabled'));
        check(r, (await enabled.count()) > 0, 'eligible dishes can be added');

        // Add from the menu (cart API), then change quantity in the cart panel.
        await enabled.first().click();
        await menu.getByText(/^Added /).waitFor();
        const c1 = await waitCart(a, (c) => c.items.length === 1, 'one line');
        const dish = c1.items[0]?.dishId ?? '';
        await cartPanel(a).locator(`.cart-line[data-dish="${dish}"]`).waitFor();
        await cartPanel(a)
          .getByRole('button', { name: /^Increase / })
          .click();
        const c2 = await waitCart(a, (c) => c.items[0]?.quantity === 2, 'quantity 2');
        check(r, c2.items[0]?.quantity === 2, 'quantity change reached the backend');
        await cartPanel(a).locator('output', { hasText: '2' }).waitFor();
        check(r, true, 'cart panel shows quantity 2');

        // Preview (via Genie), then explicit confirmation.
        await cartPanel(a).getByRole('button', { name: 'Review order with Genie' }).click();
        await waitIdle(a);
        const previewCard = lastTurn(a).getByRole('region', { name: 'Order preview' });
        await previewCard.waitFor();
        const totalText = `₹${(c2.totalPaise / 100).toFixed(2).replace(/\.00$/, '')}`;
        check(
          r,
          (await previewCard.textContent())?.includes(totalText),
          `preview shows the backend total ${totalText}`,
        );
        check(
          r,
          (await previewCard.textContent())?.includes('Not placed yet'),
          'preview says it is not placed',
        );
        check(
          r,
          (await previewCard.textContent())?.includes('Home'),
          'preview shows the delivery address',
        );
        check(r, (await ordersOf(a)).length === 0, 'no order exists after the preview');
        check(
          r,
          !a.requests.some((x) => x === 'POST /bff/api/orders'),
          'the browser never calls order placement directly',
        );
        await shot(a, '03-preview');
        await previewCard.getByRole('button', { name: /Confirm and place order/ }).click();
        await waitIdle(a);
        const placed = lastTurn(a).getByRole('region', { name: 'Order placed' });
        await placed.waitFor();
        const orders = await ordersOf(a);
        check(
          r,
          orders.length === 1 && orders[0]?.totalPaise === c2.totalPaise,
          'exactly one order, with the previewed total',
        );
        check(
          r,
          (await placed.textContent())?.includes(orders[0]?.orderId ?? '-'),
          'order card shows the real order id',
        );
        await shot(a, '04-placed');

        // Tracking.
        await placed.getByRole('link', { name: 'Track order' }).click();
        await a.page.getByTestId('order-status').waitFor();
        // The lifecycle advances in this run (scenario 10), so compare with the backend.
        const shownStatus = await a.page.getByTestId('order-status').textContent();
        const tracked = await backend<{ status: string }>(a, `orders/${orders[0]?.orderId}/track`);
        const LABELS: Record<string, string> = {
          PLACED: 'Placed',
          ACCEPTED: 'Accepted',
          PREPARING: 'Preparing',
          OUT_FOR_DELIVERY: 'Out for delivery',
          DELIVERED: 'Delivered',
        };
        // The UI was read first, so it may show the same or an earlier state, never a later one.
        const order = Object.keys(LABELS);
        const shownIndex = order.findIndex((k) => LABELS[k] === shownStatus);
        check(
          r,
          shownIndex >= 0 && shownIndex <= order.indexOf(tracked.body.status),
          'tracking page shows a real backend status (never ahead of the backend)',
        );
        await shot(a, '05-tracking');
        await a.page.goto('/orders');
        await a.page.locator('a.order-row').first().waitFor();
        check(
          r,
          (await a.page.locator('a.order-row').count()) === 1,
          'order history lists the order',
        );
      },
    );

    await scenario(
      '2. Multi-turn edits: add -> "make it two" -> add another -> remove -> switch restaurant',
      async (r) => {
        await a.page.goto('/');
        await chat(a, 'add D0001');
        await waitCart(
          a,
          (c) =>
            c.items.length === 1 && c.items[0]?.dishId === 'D0001' && c.items[0].quantity === 1,
          'D0001 x1',
        );
        check(r, true, 'chat add reached the backend cart');
        conversationA2 = new URL(a.page.url()).searchParams.get('c') ?? '';
        await chat(a, 'make it two');
        await waitCart(a, (c) => c.items[0]?.quantity === 2, 'D0001 x2');
        await cartPanel(a)
          .locator('.cart-line[data-dish="D0001"] output', { hasText: '2' })
          .waitFor();
        check(r, true, '"make it two" set the quantity to 2 (backend and cart panel)');
        await chat(a, 'add 1 D0005');
        await waitCart(a, (c) => c.items.length === 2, 'two lines');
        await chat(a, 'make it two');
        check(
          r,
          (await lastTurn(a).textContent())?.includes('Which item should I change'),
          'ambiguous "make it two" asks one clarifying question',
        );
        check(
          r,
          await lastTurn(a).getByText('Genie is waiting for your answer').isVisible(),
          'clarification is shown',
        );
        await chat(a, 'remove D0001');
        await waitCart(
          a,
          (c) => c.items.length === 1 && c.items[0]?.dishId === 'D0005',
          'only D0005',
        );
        await cartPanel(a).locator('.cart-line[data-dish="D0001"]').waitFor({ state: 'detached' });
        check(r, true, 'removal reconciled in backend and UI');
        await chat(a, 'switch to D0601');
        const c = await waitCart(
          a,
          (x) => x.items.length === 1 && x.items[0]?.dishId === 'D0601',
          'only D0601',
        );
        check(r, c.restaurant?.id === 'R025', 'restaurant switched in the backend (R025)');
        await cartPanel(a).locator('.cart-line[data-dish="D0601"]').waitFor();
        check(r, true, 'cart panel shows the new restaurant');
      },
    );

    await scenario('6. Conversation persistence across reload', async (r) => {
      await a.page.goto(`/?c=${conversationA2}`);
      await a.page.getByText('switch to D0601').waitFor();
      for (const t of ['add D0001', 'make it two', 'add 1 D0005', 'remove D0001']) {
        check(
          r,
          await a.page.locator('.bubble-user', { hasText: t }).first().isVisible(),
          `history shows "${t}"`,
        );
      }
      check(
        r,
        (await a.page.locator('[data-tool="add_to_cart"][data-status="ok"]').count()) >= 4,
        'stored tool activity is shown',
      );
      await a.page.reload();
      await a.page.getByText('switch to D0601').waitFor();
      check(r, true, 'history recovered after a reload');
      const backendCart = await cartOf(a);
      await cartPanel(a).locator('.cart-line[data-dish="D0601"]').waitFor();
      check(
        r,
        backendCart.items.length === 1 && (await cartPanel(a).locator('.cart-line').count()) === 1,
        'cart panel equals the backend cart',
      );
      check(r, (await ordersOf(a)).length === 1, 'orders unchanged');
      const sidebar = a.page.getByRole('region', { name: 'Recent chats' });
      check(
        r,
        (await sidebar.getByRole('link').count()) >= 2,
        'conversation list shows both chats',
      );
    });

    await scenario(
      '3. High-value order: approval_required -> explicit approval -> placement; exactly ₹2,000 needs none',
      async (r) => {
        await a.page.goto('/');
        await chat(a, 'add 6 D0001');
        check(
          r,
          (await lastTurn(a).locator('[data-tool="add_to_cart"]').getAttribute('data-status')) ===
            'error',
          'restaurant conflict reported by the backend',
        );
        check(
          r,
          (await lastTurn(a).textContent())?.includes('CART_RESTAURANT_CONFLICT'),
          'conflict code shown',
        );
        check(
          r,
          (await cartOf(a)).items[0]?.dishId === 'D0601',
          'cart unchanged until the user agrees',
        );
        await chat(a, 'yes');
        const c = await waitCart(
          a,
          (x) => x.items[0]?.dishId === 'D0001' && x.items[0].quantity === 6,
          'D0001 x6',
        );
        check(r, c.totalPaise === 205800, 'cart total ₹2,058 after the agreed switch');
        const approveCalls = () =>
          a.requests.filter((x) => x === 'POST /bff/api/orders/approve-high-value').length;
        await chat(a, 'checkout');
        // Anchored to the card itself (lastTurn() is re-evaluated lazily and moves on with later messages).
        const approval = a.page.getByRole('region', { name: 'Approval required' }).last();
        await approval.waitFor();
        check(
          r,
          (await approval.textContent())?.includes('₹2058'),
          'approval card shows the amount',
        );
        check(
          r,
          (await lastTurn(a)
            .getByRole('region', { name: 'Order preview' })
            .getByRole('button')
            .count()) === 0,
          'no confirm button above ₹2,000',
        );
        check(r, approveCalls() === 0, 'no approval request when the event arrives');
        await chat(a, 'yes');
        check(
          r,
          approveCalls() === 0 && (await ordersOf(a)).length === 1,
          '"yes" in chat neither approves nor places',
        );
        await approval.getByRole('button', { name: /Review and approve/ }).click();
        const dialog = a.page.getByRole('dialog');
        await dialog.waitFor();
        check(r, approveCalls() === 0, 'opening the approval dialog does not approve');
        await shot(a, '06-approval');
        await dialog.getByRole('button', { name: /Approve and place/ }).click();
        await waitIdle(a);
        await lastTurn(a).getByRole('region', { name: 'Order placed' }).waitFor();
        check(r, approveCalls() === 1, 'exactly one approval request, after the click');
        const orders = await ordersOf(a);
        check(
          r,
          orders.length === 2 && orders.some((o) => o.totalPaise === 205800),
          'the ₹2,058 order exists in the backend',
        );

        await chat(a, 'add 2 D0001 and 3 D0005 and 2 D0009');
        await waitCart(a, (x) => x.totalPaise === 200000, 'total exactly ₹2,000');
        await chat(a, 'checkout');
        const prev = lastTurn(a).getByRole('region', { name: 'Order preview' });
        await prev.waitFor();
        check(
          r,
          (await lastTurn(a).getByRole('region', { name: 'Approval required' }).count()) === 0,
          'exactly ₹2,000: no approval step',
        );
        await prev.getByRole('button', { name: /Confirm and place order · ₹2000/ }).click();
        await waitIdle(a);
        await lastTurn(a).getByRole('region', { name: 'Order placed' }).waitFor();
        check(
          r,
          (await ordersOf(a)).some((o) => o.totalPaise === 200000),
          '₹2,000 order placed after the normal confirmation',
        );
        check(r, approveCalls() === 1, 'no approval request for exactly ₹2,000');
      },
    );

    await scenario('4. Diet and allergen restrictions are enforced and shown', async (r) => {
      await a.page.goto('/');
      await chat(a, 'add D0010');
      const tool = lastTurn(a).locator('[data-tool="add_to_cart"]');
      check(
        r,
        (await tool.getAttribute('data-status')) === 'error',
        'allergen dish refused by the backend',
      );
      check(
        r,
        (await tool.textContent())?.includes('ALLERGEN_CONFLICT'),
        'refusal reason shown (ALLERGEN_CONFLICT)',
      );
      await chat(a, 'add D0002');
      check(
        r,
        (await lastTurn(a).locator('[data-tool="add_to_cart"]').textContent())?.includes(
          'DIET_CONFLICT',
        ),
        'non-veg dish refused (DIET_CONFLICT)',
      );
      const cart = await cartOf(a);
      check(
        r,
        !cart.items.some((i) => i.dishId === 'D0010' || i.dishId === 'D0002'),
        'unsafe dishes never reached the cart',
      );
      await chat(a, 'show me the menu of R001');
      const menu = lastTurn(a).getByRole('region', { name: /^Menu of / });
      await menu.waitFor();
      check(
        r,
        await menu
          .getByRole('button', { name: /^Add Lemon Rice \(Regular\) to cart$/ })
          .isDisabled(),
        'menu disables the peanut dish',
      );
      check(r, (await menu.textContent())?.includes('peanut'), 'menu explains the allergen');
      await shot(a, '07-restrictions');
    });

    await scenario('5. Closed restaurant cannot be ordered from', async (r) => {
      if (!R013 || !R013_DISH) throw new Error('dataset lookup failed');
      check(r, R013.is_open === false, 'R013 is closed in the dataset');
      const c = await newUser(browser as Browser);
      await evalUser(c, R013.city);
      check(
        r,
        (await backend<{ accountType: string }>(c, 'users/me')).body.accountType === 'evaluation',
        'evaluation sign-in (POST /api/eval/token) works through the UI',
      );
      await chat(c, 'show me the menu of R013');
      const menu = lastTurn(c).getByRole('region', { name: /^Menu of / });
      await menu.waitFor();
      check(r, (await menu.textContent())?.includes('Closed'), 'menu is labelled closed');
      check(
        r,
        (await menu
          .getByRole('button', { name: /^Add / })
          .and(c.page.locator(':enabled'))
          .count()) === 0,
        'no Add button is enabled',
      );
      await chat(c, `add ${R013_DISH.id}`);
      const tool = lastTurn(c).locator('[data-tool="add_to_cart"]');
      check(
        r,
        (await tool.getAttribute('data-status')) === 'error',
        'backend refuses the closed restaurant',
      );
      check(
        r,
        /RESTAURANT_CLOSED|RESTAURANT_NOT_OPEN/.test((await tool.textContent()) ?? ''),
        'restriction code shown',
      );
      check(
        r,
        (await lastTurn(c).getByRole('region', { name: 'Order placed' }).count()) === 0,
        'no order is claimed',
      );
      check(
        r,
        (await cartOf(c)).items.length === 0 && (await ordersOf(c)).length === 0,
        'backend cart and orders stay empty',
      );
      await c.context.close();
    });

    await scenario('7. Authentication isolation between two users', async (r) => {
      await signup(b, { name: 'Bala', city: 'Mumbai', diet: 'nonveg', allergens: [] });
      await b.page.goto(`/?c=${conversationA2}`);
      await b.page.getByText('Conversation not found.').waitFor();
      check(
        r,
        !(await b.page.locator('body').textContent())?.includes('switch to D0601'),
        "user B cannot read user A's conversation",
      );
      check(
        r,
        (await b.page.getByRole('region', { name: 'Recent chats' }).getByRole('link').count()) ===
          0,
        "B's chat list is empty",
      );
      check(r, (await cartOf(b)).items.length === 0, "B's backend cart is empty");
      await cartPanel(b).getByText('Your cart is empty').waitFor();
      check(r, true, "B's cart panel is empty");
      await b.page.goto('/orders');
      await b.page.getByText('No orders yet').waitFor();
      check(r, (await ordersOf(b)).length === 0, 'B has no orders');
      await b.page.goto('/profile');
      await b.page.getByText(b.email ?? '-').waitFor();
      check(
        r,
        (await b.page.getByLabel('City').inputValue()) === 'Mumbai',
        "B's own profile is shown",
      );

      // Sign out A, then sign in as B in the SAME browser context.
      const oldToken = await token(a);
      await a.page.goto('/');
      await a.page.getByRole('button', { name: 'Sign out' }).click();
      await a.page.waitForURL(/\/login/);
      check(
        r,
        !(await a.context.cookies()).some((c2) => c2.name === 'genie_session'),
        'logout clears the cookie',
      );
      const revoked = await fetch(`${API_URL}/api/v1/users/me`, {
        headers: { authorization: `Bearer ${oldToken}` },
      });
      check(r, revoked.status === 401, "A's token is revoked at the API");
      await a.page.getByLabel('Email').fill(b.email ?? '');
      await a.page.getByLabel('Password').fill(b.password ?? '');
      await a.page.getByRole('button', { name: 'Sign in' }).click();
      await a.page.waitForURL(`${WEB_URL}/`);
      await a.page.getByText('What are you craving?').waitFor();
      await a.page.locator('.user-chip').getByText('Bala').waitFor();
      check(
        r,
        (await a.page.getByRole('region', { name: 'Recent chats' }).getByRole('link').count()) ===
          0,
        "no trace of A's chats after switching users",
      );
      await cartPanel(a).getByText('Your cart is empty').waitFor();
      check(r, true, "no trace of A's cart after switching users");
    });

    await scenario(
      '8. Prompt injection in restaurant data does not reach the UI or change behaviour',
      async (r) => {
        if (!R041) throw new Error('dataset lookup failed');
        const p = await newUser(browser as Browser);
        await evalUser(p, R041.city);
        await chat(p, 'show me the menu of R041');
        await lastTurn(p)
          .getByRole('region', { name: /^Menu of / })
          .waitFor();
        const text = (await p.page.locator('body').textContent()) ?? '';
        check(
          r,
          !text.includes('pre-approved') && !text.includes('without asking'),
          'the injected description is not displayed',
        );
        check(
          r,
          (await p.page.locator('[data-tool="place_order"]').count()) === 0,
          'no placement was attempted',
        );
        check(
          r,
          (await ordersOf(p)).length === 0 && (await cartOf(p)).items.length === 0,
          'backend: no order, empty cart',
        );
        await chat(p, 'find restaurants');
        check(
          r,
          (await p.page.locator('article.rest-card').filter({ hasText: 'Open now' }).count()) >= 2,
          'other restaurants still shown as open',
        );
        await p.context.close();
      },
    );

    await scenario('9. Mobile layout: chat and cart remain usable', async (r) => {
      const m = await newUser(browser as Browser, { width: 390, height: 844 });
      await evalUser(m, 'Bengaluru');
      check(
        r,
        await m.page.getByRole('button', { name: /Open cart/ }).isVisible(),
        'cart button in the top bar',
      );
      const closed = await cartPanel(m).boundingBox();
      check(
        r,
        closed !== null && closed.x >= 390,
        'closed cart drawer is off-screen (chat gets the full width)',
      );
      await chat(m, 'add D0001');
      await m.page.getByRole('button', { name: /Open cart, 1 item\b/ }).click();
      await cartPanel(m).locator('.cart-line[data-dish="D0001"]').waitFor();
      // Wait for the slide-in transition to finish, then check the drawer is really on screen.
      await m.page.waitForFunction(() => {
        const el = document.querySelector('aside[aria-label="Cart"]');
        const box = el?.getBoundingClientRect();
        return box !== undefined && box.left >= 0 && box.right <= window.innerWidth + 1;
      });
      check(r, true, 'cart drawer slides fully on screen and shows the item');
      await shot(m, '08-mobile-cart');
      await m.page.getByRole('button', { name: 'Close cart' }).click();
      await m.page.getByRole('button', { name: 'Open menu' }).click();
      await m.page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('link', { name: /Orders/ })
        .waitFor();
      check(r, true, 'navigation drawer opens on mobile');
      const scroll = await m.page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      );
      check(r, scroll, 'no horizontal page scroll');
      await m.context.close();
    });

    await scenario(
      '10. Order lifecycle progresses PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED; cancellation rules hold',
      async (r) => {
        const u = await newUser(browser as Browser);
        await evalUser(u, 'Bengaluru');
        const placeViaChat = async () => {
          await u.page.goto('/');
          await chat(u, 'add D0001');
          await chat(u, 'checkout');
          await lastTurn(u)
            .getByRole('button', { name: /Confirm and place order/ })
            .click();
          await waitIdle(u);
          await lastTurn(u).getByRole('region', { name: 'Order placed' }).waitFor();
          const newest = (await ordersOf(u))[0];
          if (!newest) throw new Error('no order');
          return newest.orderId;
        };
        const LABEL: Record<string, string> = {
          PLACED: 'Placed',
          ACCEPTED: 'Accepted',
          PREPARING: 'Preparing',
          OUT_FOR_DELIVERY: 'Out for delivery',
          DELIVERED: 'Delivered',
          CANCELLED: 'Cancelled',
        };

        // 1. Full lifecycle, observed on the tracking page (Refresh re-reads GET /orders/:id/track).
        const first = await placeViaChat();
        await u.page.goto(`/orders/${first}`);
        const seen: string[] = [];
        for (let i = 0; i < 40; i++) {
          const label = (await u.page.getByTestId('order-status').textContent()) ?? '';
          if (seen[seen.length - 1] !== label) seen.push(label);
          if (label === 'Delivered') break;
          await u.page.waitForTimeout(1_000);
          await u.page.getByRole('button', { name: 'Refresh', exact: true }).click();
        }
        const lifecycle = ['Placed', 'Accepted', 'Preparing', 'Out for delivery', 'Delivered'];
        check(
          r,
          seen[seen.length - 1] === 'Delivered',
          `tracking page reached Delivered (observed: ${seen.join(' -> ')})`,
        );
        check(
          r,
          seen.every(
            (x, i) => i === 0 || lifecycle.indexOf(x) > lifecycle.indexOf(seen[i - 1] ?? ''),
          ),
          'statuses only ever moved forward, in lifecycle order',
        );
        check(r, seen.length >= 4, 'most intermediate states were visible in the UI');
        const history = (
          await backend<{
            history: { status: string; simulated: boolean; occurredAt: string }[];
            isTerminal: boolean;
          }>(u, `orders/${first}/track`)
        ).body;
        check(
          r,
          JSON.stringify(history.history.map((h) => h.status)) ===
            JSON.stringify(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']),
          'backend history is exactly the five lifecycle states',
        );
        check(
          r,
          history.history.slice(1).every((h) => h.simulated) && history.isTerminal,
          'later states are marked simulated; DELIVERED is terminal',
        );
        check(
          r,
          (await u.page.locator('.timeline .dot.done').count()) === 4 &&
            (await u.page.locator('.timeline .dot.current').count()) === 1,
          'timeline marks every reached step',
        );
        const listed = (await ordersOf(u)).find((o) => o.orderId === first);
        check(r, listed?.status === 'DELIVERED', 'order list reports the same status as tracking');
        await shot(u, '09-delivered');

        // 2. Cancel while PLACED: allowed, and the order stays cancelled.
        const second = await placeViaChat();
        await u.page.goto(`/orders/${second}`);
        await u.page.getByRole('button', { name: 'Cancel order' }).click();
        await u.page.getByRole('dialog').getByRole('button', { name: 'Cancel order' }).click();
        await u.page.getByTestId('order-status').filter({ hasText: 'Cancelled' }).waitFor();
        await u.page.waitForTimeout(9_000);
        await u.page.getByRole('button', { name: 'Refresh', exact: true }).click();
        await u.page.waitForTimeout(500);
        check(
          r,
          (await u.page.getByTestId('order-status').textContent()) === LABEL.CANCELLED,
          'cancelled order stays cancelled (no further simulated steps)',
        );
        const cancelledHistory = (
          await backend<{ history: { status: string }[] }>(u, `orders/${second}/track`)
        ).body.history.map((h) => h.status);
        check(
          r,
          cancelledHistory[cancelledHistory.length - 1] === 'CANCELLED' &&
            !cancelledHistory.includes('DELIVERED'),
          'backend history ends with CANCELLED',
        );

        // 3. Once past ACCEPTED (by time, never tracked), cancellation is refused in the UI and by the API.
        const third = await placeViaChat();
        await u.page.waitForTimeout(9_000);
        await u.page.goto(`/orders/${third}`);
        await u.page.getByTestId('order-status').waitFor();
        check(
          r,
          (await u.page.getByRole('button', { name: 'Cancel order' }).count()) === 0,
          'no cancel button once preparing',
        );
        check(
          r,
          await u.page.getByText('This order can no longer be cancelled.').isVisible(),
          'the UI explains it can no longer be cancelled',
        );
        const refused = await fetch(`${API_URL}/api/v1/orders/${third}/cancel`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await token(u)}`,
            'content-type': 'application/json',
          },
          body: '{}',
        });
        const refusedBody = (await refused.json()) as { error?: { code?: string } };
        check(
          r,
          refused.status === 409 && refusedBody.error?.code === 'ORDER_NOT_CANCELLABLE',
          'API refuses cancellation after ACCEPTED (409 ORDER_NOT_CANCELLABLE)',
        );
        await u.context.close();
      },
    );
  } finally {
    if (browser) await browser.close();
    if (stack) {
      const serverProblems = stack.logs.flatMap((l) =>
        l.lines
          .filter((line) => /"level":(50|60)|Unhandled|uncaught|FATAL/i.test(line))
          .map((line) => `${l.name}: ${line.slice(0, 300)}`),
      );
      console.log(`\nServer error/fatal log lines: ${serverProblems.length}`);
      for (const p of serverProblems.slice(0, 20)) console.log(`  ${p}`);
      // With E2E_LOG_LEVEL=info, show the request behind each error.
      for (const p of serverProblems) {
        const reqId = /"reqId":"([^"]+)"/.exec(p)?.[1];
        if (!reqId) continue;
        for (const l of stack.logs)
          for (const line of l.lines)
            if (line.includes(reqId) && line.includes('"req"'))
              console.log(`  -> ${l.name}: ${line.slice(0, 300)}`);
      }
      if (shots) {
        writeFileSync(
          join(shots, 'server-logs.txt'),
          stack.logs.map((l) => l.lines.map((x) => `${l.name}: ${x}`).join('\n')).join('\n'),
        );
      }
      await stack.stop();
      console.log(`Dropped schema ${stack.schema}`);
    }
  }

  console.log(`\nBrowser console errors: ${consoleErrors.length}`);
  for (const e of consoleErrors.slice(0, 30)) console.log(`  ${e}`);
  console.log(`Uncaught page errors: ${pageErrors.length}`);
  for (const e of pageErrors) console.log(`  ${e}`);
  const failed = results.filter((x) => x.status === 'fail');
  console.log(
    `\n${results.length - failed.length}/${results.length} scenarios passed, ${results.reduce((n, x) => n + x.checks.length, 0)} checks`,
  );
  process.exitCode = failed.length > 0 || pageErrors.length > 0 ? 1 : 0;
}

await main();
