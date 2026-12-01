/**
 * Paradigma — обработчик заявок и Telegram-бот (Cloudflare Worker, без зависимостей).
 *
 * Маршруты:
 *   POST /order  — заявка с сайта → сообщение в админ-чат.
 *   POST /tg     — вебхук Telegram: /start, приём чеков, ответы админа клиенту.
 *   GET  /setup  — один раз регистрирует вебхук (нужен ?key=WEBHOOK_SECRET).
 *
 * Секреты (wrangler secret put ...):
 *   BOT_TOKEN       — токен от @BotFather
 *   WEBHOOK_SECRET  — любая длинная случайная строка (A-Z a-z 0-9 _ -)
 * Переменные (wrangler.toml → [vars]):
 *   ADMIN_CHAT_ID   — id чата, куда падают заявки и чеки
 *   ALLOWED_ORIGIN  — адрес сайта, например https://paradigma.example
 */

// Цены считаем на сервере — не доверяем тому, что прислал браузер.
const PLANS = { Starter: 50, Studio: 90, Agency: 180 };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const TG_RE = /^@[A-Za-z0-9_]{3,32}$/;
const UID_TAG = /#uid(\d+)/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/order') return await handleOrder(request, env);
      if (url.pathname === '/tg' && request.method === 'POST') return await handleUpdate(request, env);
      if (url.pathname === '/setup' && request.method === 'GET') return await handleSetup(url, env);
      return new Response('Not found', { status: 404 });
    } catch (err) {
      console.error(err);
      // Telegram'у всегда отвечаем 200, иначе он будет повторять апдейт бесконечно.
      if (url.pathname === '/tg') return new Response('ok');
      return json({ ok: false, error: 'internal' }, 500, corsHeaders(request, env));
    }
  },
};

/* ------------------------- заявка с сайта ------------------------- */

async function handleOrder(request, env) {
  const cors = corsHeaders(request, env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, cors);

  const origin = request.headers.get('Origin');
  if (env.ALLOWED_ORIGIN && origin !== env.ALLOWED_ORIGIN) {
    return json({ ok: false, error: 'origin' }, 403, cors);
  }

  const raw = await request.text();
  if (raw.length > 2000) return json({ ok: false, error: 'too_large' }, 413, cors);

  let body;
  try { body = JSON.parse(raw); } catch { return json({ ok: false, error: 'bad_json' }, 400, cors); }

  // Ловушка для спам-ботов: поле website люди не заполняют. Делаем вид, что всё ок.
  if (body.website) return json({ ok: true }, 200, cors);

  const plan = String(body.plan || '');
  const contact = String(body.contact || '').trim();
  if (!(plan in PLANS)) return json({ ok: false, error: 'plan' }, 400, cors);
  if (contact.length > 100 || !(TG_RE.test(contact) || EMAIL_RE.test(contact))) {
    return json({ ok: false, error: 'contact' }, 400, cors);
  }

  const when = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Kyiv' });
  await tg(env, 'sendMessage', {
    chat_id: env.ADMIN_CHAT_ID,
    parse_mode: 'HTML',
    text:
      `🧾 <b>Новая заявка с сайта</b>\n` +
      `Тариф: <b>${plan}</b> — ${PLANS[plan]} $\n` +
      `Контакт: ${esc(contact)}\n` +
      `Время: ${when}\n\n` +
      `Ждём чек в боте.`,
  });

  return json({ ok: true }, 200, cors);
}

/* ------------------------- Telegram-бот ------------------------- */

async function handleUpdate(request, env) {
  if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
    return new Response('forbidden', { status: 403 });
  }
  const update = await request.json();
  const msg = update.message;
  if (!msg || !msg.chat) return new Response('ok');

  if (String(msg.chat.id) === String(env.ADMIN_CHAT_ID)) {
    await handleAdmin(msg, env);
  } else if (msg.chat.type === 'private') {
    await handleClient(msg, env);
  }
  return new Response('ok');
}

// Админ отвечает реплаем на пересланный чек/сообщение → ответ уходит клиенту.
async function handleAdmin(msg, env) {
  const ref = msg.reply_to_message;
  if (!ref) return;
  const m = UID_TAG.exec(ref.caption || ref.text || '');
  if (!m) return;

  const res = await tg(env, 'copyMessage', {
    chat_id: m[1],
    from_chat_id: msg.chat.id,
    message_id: msg.message_id,
  });
  await tg(env, 'sendMessage', {
    chat_id: msg.chat.id,
    reply_to_message_id: msg.message_id,
    text: res.ok ? '✅ Отправлено клиенту' : `⚠️ Не доставлено: ${res.description || 'ошибка'}`,
  });
}

async function handleClient(msg, env) {
  const user = msg.from || {};
  const who =
    esc([user.first_name, user.last_name].filter(Boolean).join(' ') || 'Без имени') +
    (user.username ? ` @${esc(user.username)}` : '');
  const tag = `#uid${msg.chat.id}`;
  const text = msg.text || '';

  // /start или /start pay_starter (ссылка с сайта)
  if (text.startsWith('/start')) {
    const payload = text.split(' ')[1] || '';
    const planKey = Object.keys(PLANS).find((p) => payload === `pay_${p.toLowerCase()}`);
    const planLine = planKey ? `Тариф: <b>${planKey}</b> — ${PLANS[planKey]} $\n\n` : '';
    await tg(env, 'sendMessage', {
      chat_id: msg.chat.id,
      parse_mode: 'HTML',
      text:
        `Привет! Это бот Paradigma.\n\n` +
        planLine +
        `Пришлите сюда скрин или файл чека об оплате — ключ и ссылку на скачивание ` +
        `выдадим вручную в течение 15 минут.`,
    });
    if (planKey) {
      await tg(env, 'sendMessage', {
        chat_id: env.ADMIN_CHAT_ID,
        parse_mode: 'HTML',
        text: `👋 Переход в бота с сайта: ${who} · тариф <b>${planKey}</b>\n${tag}`,
      });
    }
    return;
  }

  // Чек: фото или файл → копия в админ-чат с подписью, по которой админ ответит.
  if (msg.photo || msg.document) {
    const userCaption = msg.caption ? `\n\nКомментарий: ${esc(msg.caption)}` : '';
    await tg(env, 'copyMessage', {
      chat_id: env.ADMIN_CHAT_ID,
      from_chat_id: msg.chat.id,
      message_id: msg.message_id,
      parse_mode: 'HTML',
      caption: `💳 <b>Чек</b> от ${who}${userCaption}\n\n${tag}\n<i>Ответьте реплаем — сообщение уйдёт клиенту.</i>`,
    });
    await tg(env, 'sendMessage', {
      chat_id: msg.chat.id,
      text: 'Чек получили 👌 Проверим оплату и пришлём ключ сюда в течение 15 минут.',
    });
    return;
  }

  // Любой другой текст — тоже пересылаем админу, чтобы можно было ответить.
  if (text) {
    await tg(env, 'sendMessage', {
      chat_id: env.ADMIN_CHAT_ID,
      parse_mode: 'HTML',
      text: `💬 ${who}:\n${esc(text.slice(0, 3500))}\n\n${tag}`,
    });
    await tg(env, 'sendMessage', {
      chat_id: msg.chat.id,
      text: 'Передали сообщение, скоро ответим. Если вы уже оплатили — пришлите скрин или файл чека.',
    });
  }
}

/* ------------------------- регистрация вебхука ------------------------- */

async function handleSetup(url, env) {
  if (url.searchParams.get('key') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
  const res = await tg(env, 'setWebhook', {
    url: `${url.origin}/tg`,
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ['message'],
    drop_pending_updates: true,
  });
  return json(res, res.ok ? 200 : 500);
}

/* ------------------------- утилиты ------------------------- */

async function tg(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!data.ok) console.error(method, data.description);
  return data;
}

function corsHeaders(request, env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
