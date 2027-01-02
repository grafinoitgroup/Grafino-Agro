import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import type { DatabaseSync } from 'node:sqlite';
import { daysLeft, getTrialBalance, round2 } from './accounting.ts';
import {
  dbAll,
  dbGet,
  getAiQuotaConfig,
  getCategories,
  getExpenseCategories,
  getGeminiApiKey,
  getShopSettings,
  getStores,
  runInTransaction,
  setAiQuotaConfig,
} from './db.ts';
import { ApiError } from './operations.ts';
import type {
  AiChatResponse,
  AiImportItem,
  AiImportResponse,
  AiProposedAction,
  SafeUser,
} from '../src/types/domain.ts';

const GRAFINO_AI_MODEL = 'gemini-3.5-flash-lite';
const EXHAUSTED_MSG =
  'AI credits exhausted (0 remaining). Please contact Grafino IT Group (03336305066) to recharge credits.';

const NOT_CONFIGURED_MSG = 'AI service not configured. Contact Grafino IT Group 03336305066';

function createGeminiClient(db: DatabaseSync): GoogleGenAI {
  const apiKey = getGeminiApiKey(db);
  if (!apiKey) {
    throw new ApiError(503, NOT_CONFIGURED_MSG);
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function reserveAiCredits(
  db: DatabaseSync,
  idempotencyKey: string,
  actionType: 'chat' | 'import_products',
  cost: number,
  summary: string,
  userName: string
): { alreadyCharged: boolean; creditsRemaining: number } {
  return runInTransaction(db, () => {
    const existing = dbGet<{ id: string }>(
      db,
      'SELECT id FROM ai_credit_ledger WHERE idempotency_key = ?',
      idempotencyKey
    );
    const quota = getAiQuotaConfig(db);
    if (existing) {
      return { alreadyCharged: true, creditsRemaining: quota.creditsRemaining };
    }
    if (quota.creditsRemaining < cost) {
      throw new ApiError(402, EXHAUSTED_MSG);
    }
    const nextBalance = quota.creditsRemaining - cost;
    setAiQuotaConfig(db, { creditsRemaining: nextBalance });
    db.prepare(
      `INSERT INTO ai_credit_ledger (id, idempotency_key, action_type, credits_charged, model, summary, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `ai_${crypto.randomUUID().slice(0, 12)}`,
      idempotencyKey,
      actionType,
      cost,
      GRAFINO_AI_MODEL,
      summary.slice(0, 220),
      userName
    );
    return { alreadyCharged: false, creditsRemaining: nextBalance };
  });
}

function refundAiCredits(db: DatabaseSync, idempotencyKey: string, cost: number): void {
  try {
    runInTransaction(db, () => {
      const row = dbGet<{ id: string; credits_charged: number }>(
        db,
        'SELECT id, credits_charged FROM ai_credit_ledger WHERE idempotency_key = ?',
        idempotencyKey
      );
      if (!row || row.credits_charged <= 0) return;
      const quota = getAiQuotaConfig(db);
      setAiQuotaConfig(db, { creditsRemaining: quota.creditsRemaining + cost });
      db.prepare('DELETE FROM ai_credit_ledger WHERE id = ?').run(row.id);
    });
  } catch {
    // ignore refund errors
  }
}

function buildCompactShopContext(db: DatabaseSync, user: SafeUser): string {
  const shop = getShopSettings(db);
  const trial = getTrialBalance(db);
  const stores = getStores(db)
    .filter((s) => s.isActive)
    .map((s) => s.name);
  const categories = getCategories(db);
  const expCats = getExpenseCategories(db);
  const canRates = Boolean(user.role === 'Owner' || user.perms.purchaseRate || user.perms.view_purchase_rates);

  const products = dbAll<{
    id: string;
    name: string;
    category: string;
    sale_price: number;
    purchase_price: number;
    min_stock: number;
  }>(db, 'SELECT id, name, category, sale_price, purchase_price, min_stock FROM products LIMIT 40');

  const batches = dbAll<{
    product_id: string;
    batch_no: string;
    store: string;
    expiry: string;
    qty: number;
  }>(db, 'SELECT product_id, batch_no, store, expiry, qty FROM batches WHERE qty > 0');

  const validByProd = new Map<string, number>();
  const expiredAlerts: string[] = [];
  const soonAlerts: string[] = [];
  const prodName = new Map(products.map((p) => [p.id, p.name]));

  for (const b of batches) {
    const d = daysLeft(shop.workingDate, b.expiry);
    if (d < 0) {
      expiredAlerts.push(`${prodName.get(b.product_id) || b.product_id} [${b.batch_no}] ${b.qty}u @ ${b.store} (exp ${b.expiry})`);
    } else {
      validByProd.set(b.product_id, round2((validByProd.get(b.product_id) || 0) + Number(b.qty)));
      if (d <= 45) {
        soonAlerts.push(`${prodName.get(b.product_id) || b.product_id} [${b.batch_no}] ${b.qty}u (${d}d left)`);
      }
    }
  }

  const lowStock = products
    .map((p) => ({ ...p, qty: validByProd.get(p.id) || 0 }))
    .filter((p) => p.qty <= p.min_stock)
    .slice(0, 12)
    .map((p) => `${p.name}: ${p.qty}/${p.min_stock}`);

  const topReceivables = trial.accounts
    .filter((a) => a.balance > 0)
    .sort((a, b) => b.balance - a.balance)
    .slice(0, 6)
    .map((a) => `${a.name}: Rs ${Math.round(a.balance)}`);

  const expTodayRow = dbGet<{ total: number }>(
    db,
    'SELECT COALESCE(SUM(amount), 0) as total FROM expenses WHERE date = ?',
    shop.workingDate
  );

  return JSON.stringify({
    shop: shop.name,
    workingDate: shop.workingDate,
    userRole: user.role,
    stores,
    categories,
    expenseCategories: expCats,
    totals: {
      cashInHand: trial.totals.totalCashInHand,
      bankBalance: trial.totals.totalBankBalance,
      receivablesUdhar: trial.totals.totalReceivable,
      payablesSuppliers: trial.totals.totalPayable,
      todayExpenses: round2(expTodayRow?.total || 0),
    },
    expiredBatches: expiredAlerts.slice(0, 10),
    expiringWithin45d: soonAlerts.slice(0, 10),
    lowStock,
    topUdharCustomers: topReceivables,
    catalogSample: products.slice(0, 20).map((p) =>
      canRates
        ? { name: p.name, cat: p.category, sale: p.sale_price, cost: p.purchase_price, qty: validByProd.get(p.id) || 0 }
        : { name: p.name, cat: p.category, sale: p.sale_price, qty: validByProd.get(p.id) || 0 }
    ),
  });
}

function formatGeminiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/API_KEY_INVALID|403|PERMISSION_DENIED/i.test(msg)) {
    return new ApiError(502, NOT_CONFIGURED_MSG);
  }
  if (/429|RESOURCE_EXHAUSTED/i.test(msg)) {
    return new ApiError(429, 'AI service is temporarily rate-limited. Please retry in a moment.');
  }
  return new ApiError(502, `Grafino 2.0 AI request failed: ${msg.slice(0, 180)}`);
}

export async function runGrafinoChat(
  db: DatabaseSync,
  user: SafeUser,
  message: string,
  idempotencyKey: string
): Promise<AiChatResponse> {
  const quota = getAiQuotaConfig(db);
  const cost = quota.costChat;

  const ai = createGeminiClient(db);
  const reserved = reserveAiCredits(db, idempotencyKey, 'chat', cost, message, user.name);
  const contextJson = buildCompactShopContext(db, user);

  const systemInstruction = `You are Grafino 2.0, a concise, practical agro/pesticide shop advisor for Pakistan.
Reply in the user's language (English, Urdu, or Roman Urdu). Keep answers short and actionable.
NEVER invent purchase rates or data not in SHOP_SNAPSHOT.
If the user asks to record a shop expense (e.g., "bijli ka bill 8500 cash pay kia", "add 1500 fuel expense"), set proposedAction.kind="CREATE_EXPENSE" with exact expense details (never post automatically; user confirms first).
If guiding the user to a screen, set kind="NAVIGATE_HINT" with targetView in [pos, khata, inventory, expense, ledger, accounts, settings].
Otherwise set proposedAction.kind="NONE".`;

  try {
    const interaction = await ai.interactions.create({
      model: GRAFINO_AI_MODEL,
      system_instruction: systemInstruction,
      input: `SHOP_SNAPSHOT:\n${contextJson}\n\nUSER_REQUEST:\n${message}`,
      generation_config: { thinking_level: 'minimal' },
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            reply: { type: 'string', description: 'Concise answer for the shopkeeper.' },
            proposedAction: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['CREATE_EXPENSE', 'NAVIGATE_HINT', 'NONE'] },
                title: { type: 'string' },
                summary: { type: 'string' },
                targetView: { type: 'string' },
                expenseCategory: { type: 'string' },
                expenseAmount: { type: 'number' },
                expensePaymentMode: { type: 'string', enum: ['Cash', 'Bank'] },
                expenseReference: { type: 'string' },
                expenseNotes: { type: 'string' },
              },
              required: ['kind', 'title', 'summary'],
            },
          },
          required: ['reply', 'proposedAction'],
        },
      },
    });

    const raw = interaction.output_text?.trim() || '{}';
    let parsed: {
      reply?: string;
      proposedAction?: {
        kind?: 'CREATE_EXPENSE' | 'NAVIGATE_HINT' | 'NONE';
        title?: string;
        summary?: string;
        targetView?: string;
        expenseCategory?: string;
        expenseAmount?: number;
        expensePaymentMode?: 'Cash' | 'Bank';
        expenseReference?: string;
        expenseNotes?: string;
      };
    } = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { reply: raw, proposedAction: { kind: 'NONE', title: '', summary: '' } };
    }

    let proposedAction: AiProposedAction | null = null;
    const pa = parsed.proposedAction;
    if (pa && pa.kind === 'CREATE_EXPENSE' && Number(pa.expenseAmount || 0) > 0) {
      proposedAction = {
        kind: 'CREATE_EXPENSE',
        title: pa.title || 'Add Shop Expense',
        summary: pa.summary || 'Confirm to post this expense into Ledger & Cash/Bank.',
        expense: {
          category: pa.expenseCategory || 'Tea / Misc',
          amount: round2(Number(pa.expenseAmount)),
          paymentMode: pa.expensePaymentMode === 'Bank' ? 'Bank' : 'Cash',
          reference: pa.expenseReference || '',
          notes: pa.expenseNotes || message.slice(0, 140),
        },
      };
    } else if (pa && pa.kind === 'NAVIGATE_HINT' && pa.targetView) {
      proposedAction = {
        kind: 'NAVIGATE_HINT',
        title: pa.title || `Open ${pa.targetView}`,
        summary: pa.summary || '',
        targetView: pa.targetView,
      };
    }

    return {
      reply: parsed.reply || 'Done.',
      proposedAction,
      creditsCharged: reserved.alreadyCharged ? 0 : cost,
      creditsRemaining: reserved.creditsRemaining,
      idempotencyKey,
    };
  } catch (err) {
    if (!reserved.alreadyCharged) refundAiCredits(db, idempotencyKey, cost);
    throw formatGeminiError(err);
  }
}

export async function runGrafinoProductImport(
  db: DatabaseSync,
  user: SafeUser,
  input: {
    text?: string;
    attachmentDataUrl?: string;
    attachmentMimeType?: string;
  },
  idempotencyKey: string
): Promise<AiImportResponse> {
  const quota = getAiQuotaConfig(db);
  const cost = quota.costImport;
  const stores = getStores(db)
    .filter((s) => s.isActive)
    .map((s) => s.name);
  const categories = getCategories(db);
  const shop = getShopSettings(db);

  const label = input.text?.trim()
    ? `Import: ${input.text.trim().slice(0, 80)}`
    : `Import file (${input.attachmentMimeType || 'attachment'})`;

  const ai = createGeminiClient(db);
  const reserved = reserveAiCredits(db, idempotencyKey, 'import_products', cost, label, user.name);

  const contentBlocks: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; mime_type: string; data: string }
    | { type: 'document'; mime_type: string; data: string }
  > = [];

  if (input.attachmentDataUrl) {
    const match = input.attachmentDataUrl.match(/^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) {
      if (!reserved.alreadyCharged) refundAiCredits(db, idempotencyKey, cost);
      throw new ApiError(400, 'Invalid attachment format. Upload a PNG, JPEG, WebP image, or PDF document.');
    }
    const mime = match[1].toLowerCase();
    const data = match[2];
    if (mime === 'application/pdf') {
      contentBlocks.push({ type: 'document', mime_type: 'application/pdf', data });
    } else if (['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(mime)) {
      contentBlocks.push({ type: 'image', mime_type: mime === 'image/jpg' ? 'image/jpeg' : mime, data });
    } else {
      if (!reserved.alreadyCharged) refundAiCredits(db, idempotencyKey, cost);
      throw new ApiError(400, 'Supported attachments: PNG, JPEG, WebP images or PDF documents.');
    }
  }

  const prompt = `Extract agro/pesticide products and stock batches from ANY format (Urdu, Roman Urdu, English, WhatsApp forward, CSV, table, or attached invoice/PDF).
Known categories: ${categories.join(', ')}. Active stores: ${stores.join(', ')}. Default working date: ${shop.workingDate}.
Rules:
- Convert cartons to total units if both carton qty and unitsPerCarton are given; put units in shopQty/godownQty (default to shopQty if store not specified).
- Missing expiry: default "2028-06-30". Missing batchNo: generate short code like "AI-01". Missing unitsPerCarton: 1.
- Missing salePrice: estimate 0 (user will review & confirm before saving).
${input.text?.trim() ? `\nINPUT TEXT:\n${input.text.trim().slice(0, 12000)}` : ''}`;

  contentBlocks.push({ type: 'text', text: prompt });

  try {
    const interaction = await ai.interactions.create({
      model: GRAFINO_AI_MODEL,
      system_instruction:
        'You extract structured Pakistani pesticide/agro product & stock-in lists accurately. Return valid JSON matching the schema.',
      input: contentBlocks,
      generation_config: { thinking_level: 'minimal' },
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  category: { type: 'string' },
                  company: { type: 'string' },
                  pack: { type: 'string' },
                  unitsPerCarton: { type: 'number' },
                  batchNo: { type: 'string' },
                  expiry: { type: 'string' },
                  purchasePrice: { type: 'number' },
                  salePrice: { type: 'number' },
                  shopQty: { type: 'number' },
                  godownQty: { type: 'number' },
                  notes: { type: 'string' },
                },
                required: ['name', 'category', 'pack', 'unitsPerCarton', 'batchNo', 'expiry', 'purchasePrice', 'salePrice', 'shopQty', 'godownQty'],
              },
            },
          },
          required: ['summary', 'items'],
        },
      },
    });

    const raw = interaction.output_text?.trim() || '{"summary":"","items":[]}';
    const parsed = JSON.parse(raw) as { summary?: string; items?: Array<Record<string, unknown>> };
    const cleanItems: AiImportItem[] = (Array.isArray(parsed.items) ? parsed.items : [])
      .map((it) => {
        const expRaw = String(it.expiry || '2028-06-30');
        const expiry = /^\d{4}-\d{2}-\d{2}$/.test(expRaw) ? expRaw : '2028-06-30';
        return {
          name: String(it.name || '').trim(),
          category: String(it.category || categories[0] || 'Herbicide').trim(),
          company: String(it.company || 'Greenlet International').trim(),
          pack: String(it.pack || 'Unit').trim(),
          unitsPerCarton: Math.max(1, Math.floor(Number(it.unitsPerCarton || 1))),
          batchNo: String(it.batchNo || `AI-${Math.floor(100 + Math.random() * 899)}`).trim(),
          expiry,
          purchasePrice: Math.max(0, round2(Number(it.purchasePrice || 0))),
          salePrice: Math.max(0, round2(Number(it.salePrice || 0))),
          shopQty: Math.max(0, round2(Number(it.shopQty || 0))),
          godownQty: Math.max(0, round2(Number(it.godownQty || 0))),
          notes: it.notes ? String(it.notes) : '',
        };
      })
      .filter((it) => it.name.length >= 2);

    return {
      summary: parsed.summary || `Extracted ${cleanItems.length} product item(s). Review before confirming.`,
      items: cleanItems,
      creditsCharged: reserved.alreadyCharged ? 0 : cost,
      creditsRemaining: reserved.creditsRemaining,
      idempotencyKey,
    };
  } catch (err) {
    if (!reserved.alreadyCharged) refundAiCredits(db, idempotencyKey, cost);
    throw formatGeminiError(err);
  }
}

export async function testGeminiApiKey(
  db: DatabaseSync,
  candidateKey?: string
): Promise<{
  ok: boolean;
  source: 'input' | 'database' | 'env' | 'none';
  maskedLast4: string | null;
  model: string;
  message: string;
}> {
  const trimmedCandidate = String(candidateKey || '').trim();
  let apiKey = trimmedCandidate;
  let source: 'input' | 'database' | 'env' | 'none' = trimmedCandidate ? 'input' : 'none';

  if (!apiKey) {
    const dbKeyRow = dbGet<{ value: string }>(
      db,
      'SELECT value FROM settings WHERE key = ?',
      'gemini_api_key_enc'
    );
    apiKey = getGeminiApiKey(db);
    if (apiKey) {
      source = dbKeyRow?.value ? 'database' : process.env.GEMINI_API_KEY?.trim() ? 'env' : 'none';
    }
  }

  if (!apiKey) {
    return {
      ok: false,
      source: 'none',
      maskedLast4: null,
      model: GRAFINO_AI_MODEL,
      message: 'No Gemini API key configured to test.',
    };
  }

  const maskedLast4 = apiKey.slice(-4);
  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    await ai.interactions.create({
      model: GRAFINO_AI_MODEL,
      input: 'Reply with OK.',
      generation_config: { thinking_level: 'minimal' },
      store: false,
    });
    return {
      ok: true,
      source,
      maskedLast4,
      model: GRAFINO_AI_MODEL,
      message: `API key verified successfully (****${maskedLast4}).`,
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const sanitized = raw.replace(apiKey, '***').slice(0, 180);
    return {
      ok: false,
      source,
      maskedLast4,
      model: GRAFINO_AI_MODEL,
      message: /API_KEY_INVALID|403|PERMISSION_DENIED/i.test(raw)
        ? 'API key rejected by Gemini (invalid or unauthorized).'
        : /429|RESOURCE_EXHAUSTED/i.test(raw)
        ? 'API key is valid, but currently rate-limited (429).'
        : `Connection test failed: ${sanitized}`,
    };
  }
}

