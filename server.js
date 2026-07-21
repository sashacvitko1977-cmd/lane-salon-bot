/**
 * Lane Salon — Telegram-бот записи
 *
 * Клиент: свободные места → услуга → дата/время → данные → бронь
 * Мастер (@butik_43): уведомление о новой записи
 *
 * Railway: HTTP health на PORT + long polling Telegram
 */

require('dotenv').config();
const dns = require('dns');
const fs = require('fs');
const http = require('http');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');
const flow = require('./flow');
const catalog = require('./catalog');

// node-telegram-bot-api deprecation noise / cancel fixes
process.env.NTBA_FIX_319 = process.env.NTBA_FIX_319 || '1';
process.env.NTBA_FIX_350 = process.env.NTBA_FIX_350 || '1';

const IS_RAILWAY = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
    process.env.RAILWAY_PROJECT_ID ||
    process.env.RAILWAY_SERVICE_ID
);
const PORT = Number(process.env.PORT) || 3000;

// Windows / сети: предпочитаем IPv4 к api.telegram.org
try {
  dns.setDefaultResultOrder('ipv4first');
} catch (_) {
  /* Node < 17 */
}
try {
  const net = require('net');
  if (typeof net.setDefaultAutoSelectFamily === 'function') {
    net.setDefaultAutoSelectFamily(false);
  }
} catch (_) {
  /* ignore */
}

const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const ADMIN_USERNAME = (
  process.env.ADMIN_USERNAME ||
  catalog.contacts.adminUsername ||
  'butik_43'
)
  .replace(/^@/, '')
  .toLowerCase();

let ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID
  ? String(process.env.ADMIN_CHAT_ID).trim()
  : '';

/**
 * Прокси только если явно задан и не localhost на Railway
 * (на Railway Telegram доступен напрямую)
 */
function resolveProxy() {
  const fromEnv = (
    process.env.TELEGRAM_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.http_proxy ||
    ''
  ).trim();
  if (!fromEnv) return '';
  const isLocal =
    /127\.0\.0\.1|localhost|0\.0\.0\.0/i.test(fromEnv) ||
    fromEnv.includes('[::1]');
  if (IS_RAILWAY && isLocal) {
    console.log('ℹ️  Локальный прокси на Railway игнорируется — прямое подключение');
    return '';
  }
  return fromEnv;
}

const PROXY_URL = resolveProxy();
if (PROXY_URL) {
  process.env.HTTPS_PROXY = process.env.HTTPS_PROXY || PROXY_URL;
  process.env.HTTP_PROXY = process.env.HTTP_PROXY || PROXY_URL;
}

// Persistent volume on Railway if mounted, else local data/
const DATA_DIR =
  process.env.DATA_DIR ||
  process.env.RAILWAY_VOLUME_MOUNT_PATH ||
  path.join(__dirname, 'data');
const BOOKINGS_FILE = path.join(DATA_DIR, 'bookings.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');

/* ========== Storage ========== */

function ensureData() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(BOOKINGS_FILE)) fs.writeFileSync(BOOKINGS_FILE, '[]');
  if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, '{}');
  if (!ADMIN_CHAT_ID && fs.existsSync(ADMIN_FILE)) {
    try {
      const saved = JSON.parse(fs.readFileSync(ADMIN_FILE, 'utf8'));
      if (saved.chatId) ADMIN_CHAT_ID = String(saved.chatId);
    } catch (_) {
      /* ignore */
    }
  }
}

function setAdminChatId(chatId, username) {
  ADMIN_CHAT_ID = String(chatId);
  writeJson(ADMIN_FILE, {
    chatId: ADMIN_CHAT_ID,
    username: username || ADMIN_USERNAME,
    savedAt: new Date().toISOString(),
  });
  console.log(`👑 ADMIN_CHAT_ID сохранён: ${ADMIN_CHAT_ID}`);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function getBookings() {
  return readJson(BOOKINGS_FILE, []);
}

function saveBookings(list) {
  writeJson(BOOKINGS_FILE, list);
}

function getUsers() {
  return readJson(USERS_FILE, {});
}

function saveUsers(users) {
  writeJson(USERS_FILE, users);
}

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

function isValidPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 12;
}

function formatPrice(n) {
  return new Intl.NumberFormat('ru-RU').format(n) + ' ₽';
}

function isAdmin(chatId, username) {
  if (ADMIN_CHAT_ID && String(chatId) === String(ADMIN_CHAT_ID)) return true;
  if (username && String(username).toLowerCase() === ADMIN_USERNAME) return true;
  return false;
}

function maybePromoteAdmin(msg) {
  const username = (msg.from?.username || '').toLowerCase();
  if (username === ADMIN_USERNAME) {
    if (!ADMIN_CHAT_ID || String(ADMIN_CHAT_ID) !== String(msg.chat.id)) {
      setAdminChatId(msg.chat.id, username);
    }
    return true;
  }
  return false;
}

function bookingNotifyText(b, title) {
  const lines = [
    title || '🌸 Новая запись — Lane Salon',
    '',
    `💅 Услуга: ${b.serviceName}`,
    `💗 Мастер: ${b.masterName}`,
    `📅 Дата: ${flow.formatDateRu(b.date)}`,
    `🕐 Время: ${b.time}`,
    `⏱ Длительность: ${b.duration || '—'} мин`,
    `💰 Сумма: ${formatPrice(b.price)}`,
    '',
    `👤 Клиент: ${b.clientName}`,
    `📞 Телефон: ${b.phone}`,
  ];
  if (b.comment) lines.push(`💬 Комментарий: ${b.comment}`);
  if (b.telegramChatId) {
    lines.push(`💬 TG chat: ${b.telegramChatId}`);
  }
  lines.push('', `🆔 ${b.id}`);
  return lines.join('\n');
}

/* ========== Users ========== */

function ensureUser(msg) {
  const chatId = msg.chat.id;
  const users = getUsers();
  const key = String(chatId);
  if (!users[key]) {
    users[key] = {
      chatId,
      username: msg.from?.username || '',
      firstName: msg.from?.first_name || '',
      phone: '',
      name: msg.from?.first_name || '',
      createdAt: new Date().toISOString(),
    };
    saveUsers(users);
  }
  return users[key];
}

function updateUser(chatId, patch) {
  const users = getUsers();
  const key = String(chatId);
  users[key] = { ...(users[key] || { chatId }), ...patch, chatId };
  saveUsers(users);
  return users[key];
}

function getUserBookings(chatId, includePast = false) {
  const user = getUsers()[String(chatId)];
  const phones = new Set();
  if (user?.phone) phones.add(normalizePhone(user.phone));

  const now = new Date();
  now.setHours(0, 0, 0, 0);

  return getBookings()
    .filter((b) => {
      if (b.status === 'cancelled' && !includePast) return false;
      const byPhone =
        phones.size && phones.has(normalizePhone(b.phone));
      const byChat = String(b.telegramChatId) === String(chatId);
      if (!byPhone && !byChat) return false;
      if (includePast) return true;
      return new Date(b.date + 'T00:00:00') >= now && b.status !== 'cancelled';
    })
    .sort((a, b) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`));
}

/* ========== Bot helpers ========== */

async function safeSend(instance, chatId, text, opts) {
  try {
    return await instance.sendMessage(chatId, text, opts);
  } catch (err) {
    console.error(`sendMessage → ${chatId}:`, err.message);
    // retry without parse_mode if markdown broken
    if (opts?.parse_mode) {
      try {
        const { parse_mode, ...rest } = opts;
        return await instance.sendMessage(chatId, text, rest);
      } catch (err2) {
        console.error(`sendMessage retry → ${chatId}:`, err2.message);
      }
    }
    return null;
  }
}

async function sendMainMenu(instance, chatId, text, username) {
  await safeSend(instance, chatId, text || flow.welcomeText(), {
    parse_mode: 'Markdown',
    reply_markup: flow.mainKeyboard(isAdmin(chatId, username)),
  });
}

async function startBooking(instance, chatId, preset) {
  const draft = {
    step: 'service',
    serviceId: preset?.serviceId || null,
    masterId: preset?.masterId || null,
    date: preset?.date || null,
    time: preset?.time || null,
    clientName: '',
    phone: '',
  };

  // предвыбор из «свободных мест»
  if (draft.serviceId && draft.date && draft.time) {
    const masters = flow.mastersForService(draft.serviceId);
    if (masters.length === 1) draft.masterId = masters[0].id;
    if (!draft.masterId && masters.length) {
      draft.step = 'master';
      flow.setSession(chatId, draft);
      await instance.sendMessage(
        chatId,
        `🌸 *Запись*\n\nУслуга уже выбрана. Выберите мастера:`,
        {
          parse_mode: 'Markdown',
          reply_markup: flow.mastersKeyboard(draft.serviceId),
        }
      );
      return;
    }
    draft.step = 'name';
    flow.setSession(chatId, draft);
    const s = flow.getService(draft.serviceId);
    await instance.sendMessage(
      chatId,
      `🌸 *Запись*\n\n` +
        `Услуга: *${s ? s.name : '—'}*\n` +
        `Дата: ${flow.formatDateRu(draft.date)}\n` +
        `Время: *${draft.time}*\n\n` +
        `Как вас зовут? 💕`,
      { parse_mode: 'Markdown' }
    );
    return;
  }

  if (draft.serviceId) {
    const masters = flow.mastersForService(draft.serviceId);
    if (masters.length === 1) {
      draft.masterId = masters[0].id;
      draft.step = 'date';
      flow.setSession(chatId, draft);
      await instance.sendMessage(
        chatId,
        `🌸 *Запись*\n\nВыберите дату:`,
        {
          parse_mode: 'Markdown',
          reply_markup: flow.datesKeyboard(),
        }
      );
      return;
    }
    draft.step = 'master';
    flow.setSession(chatId, draft);
    await instance.sendMessage(chatId, `🌸 *Запись*\n\nВыберите мастера:`, {
      parse_mode: 'Markdown',
      reply_markup: flow.mastersKeyboard(draft.serviceId),
    });
    return;
  }

  flow.setSession(chatId, draft);
  await instance.sendMessage(chatId, '🌸 *Новая запись*\n\nВыберите услугу:', {
    parse_mode: 'Markdown',
    reply_markup: flow.servicesKeyboard(),
  });
}

async function showMyBookings(instance, chatId) {
  const list = getUserBookings(chatId);
  if (!list.length) {
    await instance.sendMessage(
      chatId,
      '📋 У вас пока нет предстоящих записей.\n\nНажмите «🌸 Записаться» — выберем уютное время 💕',
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🌸 Записаться', callback_data: 'b:start' }],
          ],
        },
      }
    );
    return;
  }
  const text =
    '📋 *Ваши записи*\n\n' +
    list
      .map(
        (b, i) =>
          `${i + 1}. *${b.serviceName}*\n` +
          `   ${flow.formatDateRu(b.date)} · ${b.time}\n` +
          `   ${b.masterName} · ${formatPrice(b.price)}\n` +
          `   ${b.status === 'cancelled' ? '❌ отменена' : '✅ подтверждена'}`
      )
      .join('\n\n');
  await instance.sendMessage(chatId, text, {
    parse_mode: 'Markdown',
    reply_markup: flow.myBookingsKeyboard(
      list.filter((b) => b.status !== 'cancelled')
    ),
  });
}

async function showToday(instance, chatId, username) {
  if (!isAdmin(chatId, username)) {
    await instance.sendMessage(chatId, 'Команда только для мастера 👑');
    return;
  }
  const today = flow.toISO(new Date());
  const list = getBookings()
    .filter((b) => b.date === today && b.status !== 'cancelled')
    .sort((a, b) => a.time.localeCompare(b.time));
  if (!list.length) {
    await instance.sendMessage(chatId, '🌸 На сегодня записей нет. Можно отдохнуть 💗');
    return;
  }
  const text =
    `👑 *Сегодня (${flow.formatDateRu(today)})* — ${list.length}\n\n` +
    list
      .map(
        (b) =>
          `• *${b.time}* ${b.serviceName}\n  👤 ${b.clientName}\n  📞 ${b.phone}\n  ${b.masterName}`
      )
      .join('\n\n');
  await instance.sendMessage(chatId, text, { parse_mode: 'Markdown' });
}

async function showAllBookings(instance, chatId, username) {
  if (!isAdmin(chatId, username)) {
    await instance.sendMessage(chatId, 'Команда только для мастера 👑');
    return;
  }
  const list = getBookings()
    .filter((b) => b.status !== 'cancelled')
    .sort((a, b) => `${b.date}${b.time}`.localeCompare(`${a.date}${a.time}`))
    .slice(0, 25);
  if (!list.length) {
    await instance.sendMessage(chatId, 'Записей пока нет 🌸');
    return;
  }
  const text =
    `📑 *Последние записи* (${list.length})\n\n` +
    list
      .map(
        (b) =>
          `• ${flow.formatDateRu(b.date)} ${b.time}\n  ${b.serviceName}\n  👤 ${b.clientName} · ${b.phone}`
      )
      .join('\n\n');
  await instance.sendMessage(chatId, text, { parse_mode: 'Markdown' });
}

async function cancelBookingById(instance, chatId, id, username) {
  const bookings = getBookings();
  const idx = bookings.findIndex((b) => b.id === id);
  if (idx < 0) {
    await instance.sendMessage(chatId, 'Запись не найдена.');
    return;
  }
  const b = bookings[idx];
  const user = getUsers()[String(chatId)];
  const isOwner =
    String(b.telegramChatId) === String(chatId) ||
    (user?.phone && normalizePhone(user.phone) === normalizePhone(b.phone));
  if (!isOwner && !isAdmin(chatId, username)) {
    await instance.sendMessage(chatId, 'Нельзя отменить чужую запись.');
    return;
  }
  if (b.status === 'cancelled') {
    await instance.sendMessage(chatId, 'Эта запись уже отменена.');
    return;
  }
  bookings[idx] = {
    ...b,
    status: 'cancelled',
    cancelledAt: new Date().toISOString(),
  };
  saveBookings(bookings);
  await instance.sendMessage(
    chatId,
    `❌ Запись отменена:\n${b.serviceName}\n${flow.formatDateRu(b.date)} · ${b.time}`
  );
  if (ADMIN_CHAT_ID && String(chatId) !== String(ADMIN_CHAT_ID)) {
    await safeSend(
      instance,
      ADMIN_CHAT_ID,
      `❌ Клиент отменил запись\n\n${bookingNotifyText(bookings[idx], '❌ Отмена — Lane Salon')}`
    );
  }
}

async function finalizeBooking(instance, chatId, draft) {
  const booking = flow.buildBooking(draft, chatId);
  if (!booking) {
    await instance.sendMessage(
      chatId,
      'Ошибка данных записи. Начните снова: «🌸 Записаться»'
    );
    flow.clearSession(chatId);
    return;
  }

  const free = flow.getAvailableSlots(
    booking.masterId,
    booking.date,
    booking.serviceId,
    getBookings()
  );
  if (!free.includes(booking.time)) {
    await instance.sendMessage(
      chatId,
      'К сожалению, это время только что заняли 😔\nВыберите другое:',
      { reply_markup: flow.timesKeyboard(free) }
    );
    draft.step = 'time';
    flow.setSession(chatId, draft);
    return;
  }

  const list = getBookings();
  list.push(booking);
  saveBookings(list);

  updateUser(chatId, {
    phone: booking.phone,
    name: booking.clientName,
    firstName: booking.clientName,
  });

  flow.clearSession(chatId);

  await instance.sendMessage(
    chatId,
    `✅ *Вы записаны!*\n\n` +
      `💅 ${booking.serviceName}\n` +
      `💗 ${booking.masterName}\n` +
      `📅 ${flow.formatDateRu(booking.date)} · *${booking.time}*\n` +
      `💰 ${formatPrice(booking.price)}\n\n` +
      `Ждём вас в *Lane Salon* 🌸💕`,
    {
      parse_mode: 'Markdown',
      reply_markup: flow.mainKeyboard(isAdmin(chatId)),
    }
  );

  // уведомление мастеру
  if (ADMIN_CHAT_ID && String(ADMIN_CHAT_ID) !== String(chatId)) {
    await safeSend(
      instance,
      ADMIN_CHAT_ID,
      bookingNotifyText(booking, '🌸 Новая запись — Lane Salon')
    );
  } else if (!ADMIN_CHAT_ID) {
    console.warn(
      '⚠️ ADMIN_CHAT_ID не задан. Пусть @butik_43 напишет боту /start'
    );
  }
}

/* ========== HTTP health (Railway) ========== */

function startHealthServer() {
  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (url === '/health' || url === '/' || url.startsWith('/health?')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'lane-salon-bot',
          bot: Boolean(BOT_TOKEN),
          admin: Boolean(ADMIN_CHAT_ID),
          railway: IS_RAILWAY,
          uptime: Math.floor(process.uptime()),
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`💗 HTTP health http://0.0.0.0:${PORT}/health`);
  });

  server.on('error', (err) => {
    console.error('HTTP server error:', err.message);
  });

  return server;
}

/* ========== Init ========== */

ensureData();
console.log(`📁 DATA_DIR: ${DATA_DIR}`);
console.log(`🌐 Прокси: ${PROXY_URL || 'нет (прямое подключение)'}`);
console.log(`☁️  Railway: ${IS_RAILWAY ? 'yes' : 'no'}`);
console.log(`👑 Админ username: @${ADMIN_USERNAME}`);
if (ADMIN_CHAT_ID) console.log(`👑 ADMIN_CHAT_ID: ${ADMIN_CHAT_ID}`);
else
  console.log(
    `ℹ️  ADMIN_CHAT_ID пока нет — @${ADMIN_USERNAME} должен написать боту /start`
  );

// Health server всегда — Railway проверяет PORT
startHealthServer();

if (!BOT_TOKEN || BOT_TOKEN.length < 20) {
  console.error(
    '❌ BOT_TOKEN не задан. В Railway → Variables добавьте BOT_TOKEN'
  );
  // Не выходим сразу: health остаётся 200, в логах видно проблему
  // (иначе Deployment crashed без понятного uptime)
  if (!IS_RAILWAY) process.exit(1);
}

const botOptions = {
  polling: BOT_TOKEN
    ? {
        interval: 1000,
        autoStart: true,
        params: { timeout: 30 },
      }
    : false,
  request: {
    timeout: 60000,
    forever: true,
  },
};

if (PROXY_URL) {
  botOptions.request.proxy = PROXY_URL;
}

const bot = BOT_TOKEN
  ? new TelegramBot(BOT_TOKEN, botOptions)
  : {
      on() {},
      onText() {},
      sendMessage: async () => null,
      answerCallbackQuery: async () => null,
      getMe: async () => null,
    };

if (BOT_TOKEN) {
  bot
    .getMe()
    .then((me) => {
      console.log(`🤖 Бот @${me.username} запущен (id: ${me.id})`);
    })
    .catch((err) => {
      console.error('❌ Ошибка Telegram getMe:', err.message);
      if (!IS_RAILWAY) {
        console.error(
          '   Если в РФ — укажите TELEGRAM_PROXY в .env (например http://127.0.0.1:10809)'
        );
      }
    });

  let conflictLogged = false;
  bot.on('polling_error', (err) => {
    const msg = err?.message || String(err);
    // 409 = другой инстанс уже polling (локальный + Railway)
    if (msg.includes('409') || /Conflict/i.test(msg)) {
      if (!conflictLogged) {
        conflictLogged = true;
        console.error(
          '⚠️  Conflict 409: другой процесс уже слушает этого бота.\n' +
            '   Остановите локальный npm start / второй деплой — оставьте только Railway.'
        );
      }
      return;
    }
    console.error('Polling error:', msg);
  });
}

process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
  // не роняем процесс на сетевых ошибках Telegram
  console.error('uncaughtException:', err?.message || err);
});

// Graceful stop on Railway redeploy
function shutdown(signal) {
  console.log(`${signal}: shutting down...`);
  try {
    if (bot && typeof bot.stopPolling === 'function') {
      bot.stopPolling();
    }
  } catch (_) {
    /* ignore */
  }
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

/* —— /start —— */
bot.onText(/\/start/, async (msg) => {
  try {
    const chatId = msg.chat.id;
    ensureUser(msg);
    const promoted = maybePromoteAdmin(msg);

    let text = flow.welcomeText();
    if (promoted) {
      text =
        `👑 Вы подключены как мастер Lane Salon.\n` +
        `Новые записи будут приходить сюда 💕\n\n` +
        text;
    }

    await sendMainMenu(bot, chatId, text, msg.from?.username);
  } catch (err) {
    console.error('/start error:', err.message);
  }
});

/* —— reply keyboard texts —— */
bot.on('message', async (msg) => {
  if (!msg.text || msg.text.startsWith('/')) return;

  const chatId = msg.chat.id;
  const text = msg.text.trim();
  const username = msg.from?.username;

  try {
  ensureUser(msg);
  maybePromoteAdmin(msg);

  const session = flow.getSession(chatId);

  // FSM: имя / телефон
  if (session && session.step === 'name') {
    const name = text.slice(0, 80);
    if (name.length < 2) {
      await bot.sendMessage(chatId, 'Напишите, пожалуйста, имя (минимум 2 буквы) 💕');
      return;
    }
    session.clientName = name;
    session.step = 'phone';
    flow.setSession(chatId, session);
    await bot.sendMessage(
      chatId,
      `Спасибо, *${flow.escMd(name)}*! 🌸\n\nОставьте номер телефона для связи:\nнапример +7 999 123-45-67`,
      { parse_mode: 'Markdown' }
    );
    return;
  }

  if (session && session.step === 'phone') {
    if (!isValidPhone(text)) {
      await bot.sendMessage(
        chatId,
        'Не похоже на телефон 📱\nВведите номер, например: +7 999 123-45-67'
      );
      return;
    }
    session.phone = text.trim();
    session.step = 'confirm';
    flow.setSession(chatId, session);
    await bot.sendMessage(chatId, flow.draftSummary(session), {
      parse_mode: 'Markdown',
      reply_markup: flow.bookConfirmKeyboard(),
    });
    return;
  }

  // главное меню
  if (text === '🌸 Записаться' || text === 'Записаться') {
    await startBooking(bot, chatId);
    return;
  }

  if (text === '📅 Свободные места' || text === 'Свободные места') {
    await bot.sendMessage(
      chatId,
      '📅 *Свободные места*\n\nВыберите услугу — покажем свободные дни и время 💗',
      {
        parse_mode: 'Markdown',
        reply_markup: flow.freeSlotsPickServiceKeyboard(),
      }
    );
    return;
  }

  if (text === '💅 Услуги' || text === 'Услуги') {
    await bot.sendMessage(chatId, flow.servicesListText(), {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '🌸 Записаться', callback_data: 'b:start' }],
        ],
      },
    });
    return;
  }

  if (
    text === '💕 Связаться с мастером' ||
    text === 'Связаться с мастером' ||
    text === 'Контакты'
  ) {
    await bot.sendMessage(chatId, flow.contactsText(), {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: '💬 Написать мастеру',
              url: `https://t.me/${ADMIN_USERNAME}`,
            },
          ],
        ],
      },
    });
    return;
  }

  if (text === '📋 Мои записи' || text === 'Мои записи') {
    await showMyBookings(bot, chatId);
    return;
  }

  if (text === '💗 О салоне' || text === 'О салоне') {
    await bot.sendMessage(chatId, flow.aboutText(), {
      parse_mode: 'Markdown',
      reply_markup: flow.mainKeyboard(isAdmin(chatId, username)),
    });
    return;
  }

  if (text === '👑 Сегодня' || text === 'Сегодня') {
    await showToday(bot, chatId, username);
    return;
  }

  if (text === '📑 Все записи' || text === 'Все записи') {
    await showAllBookings(bot, chatId, username);
    return;
  }

  // если пользователь просто пишет текст без сессии
  if (!session) {
    await bot.sendMessage(
      chatId,
      'Выберите действие в меню ниже 🌸\nИли нажмите /start',
      { reply_markup: flow.mainKeyboard(isAdmin(chatId, username)) }
    );
  }
  } catch (err) {
    console.error('message handler:', err.message);
    try {
      await bot.sendMessage(
        chatId,
        'Что-то пошло не так 🌸 Попробуйте /start или кнопку из меню.'
      );
    } catch (_) {
      /* ignore */
    }
  }
});

/* —— callbacks —— */
bot.on('callback_query', async (q) => {
  const chatId = q.message?.chat?.id;
  const data = q.data || '';
  const username = q.from?.username;

  try {
  ensureUser({ chat: q.message.chat, from: q.from });
  maybePromoteAdmin({ chat: q.message.chat, from: q.from });

  try {
    await bot.answerCallbackQuery(q.id);
  } catch (_) {
    /* ignore */
  }

  // меню
  if (data === 'menu') {
    flow.clearSession(chatId);
    await sendMainMenu(bot, chatId, flow.welcomeText(), username);
    return;
  }

  // отмена записи
  if (data.startsWith('c:')) {
    const id = data.slice(2);
    await cancelBookingById(bot, chatId, id, username);
    return;
  }

  // просмотр свободных мест
  if (data === 'free:start') {
    await bot.sendMessage(
      chatId,
      '📅 *Свободные места*\n\nВыберите услугу:',
      {
        parse_mode: 'Markdown',
        reply_markup: flow.freeSlotsPickServiceKeyboard(),
      }
    );
    return;
  }

  if (data.startsWith('free:s:')) {
    const serviceId = data.slice('free:s:'.length);
    const s = flow.getService(serviceId);
    if (!s) {
      await bot.sendMessage(chatId, 'Услуга не найдена.');
      return;
    }
    await bot.sendMessage(
      chatId,
      `📅 *${s.emoji || '🌸'} ${s.name}*\n\nВыберите дату:`,
      {
        parse_mode: 'Markdown',
        reply_markup: flow.freeSlotsDatesKeyboard(serviceId),
      }
    );
    return;
  }

  if (data.startsWith('free:d:')) {
    // free:d:serviceId:YYYY-MM-DD
    const rest = data.slice('free:d:'.length);
    const parts = rest.split(':');
    const date = parts.pop();
    const serviceId = parts.join(':');
    const s = flow.getService(serviceId);
    const masters = flow.mastersForService(serviceId);
    if (!s || !masters.length) {
      await bot.sendMessage(chatId, 'Не удалось найти мастера для услуги.');
      return;
    }

    // объединяем свободные слоты по первому мастеру (у Lane — 1 мастер на направление)
    // если несколько — берём слоты, свободные хотя бы у одного
    let slots = [];
    if (masters.length === 1) {
      slots = flow.getAvailableSlots(
        masters[0].id,
        date,
        serviceId,
        getBookings()
      );
    } else {
      const set = new Set();
      for (const m of masters) {
        for (const t of flow.getAvailableSlots(
          m.id,
          date,
          serviceId,
          getBookings()
        )) {
          set.add(t);
        }
      }
      slots = Array.from(set).sort();
    }

    if (!slots.length) {
      await bot.sendMessage(
        chatId,
        `😔 На *${flow.formatDateRu(date)}* свободных мест нет.\nВыберите другую дату 💕`,
        {
          parse_mode: 'Markdown',
          reply_markup: flow.freeSlotsDatesKeyboard(serviceId),
        }
      );
      return;
    }

    await bot.sendMessage(
      chatId,
      `💗 *Свободно ${flow.formatDateRu(date)}*\n` +
        `Услуга: ${s.name}\n\n` +
        `Выберите время — сразу перейдёте к записи 🌸`,
      {
        parse_mode: 'Markdown',
        reply_markup: flow.freeSlotsTimesKeyboard(serviceId, date, slots),
      }
    );
    return;
  }

  if (data.startsWith('free:book:')) {
    // free:book:serviceId:date:time
    const rest = data.slice('free:book:'.length);
    // serviceId may contain hyphens; date is YYYY-MM-DD; time HH:MM
    const m = rest.match(/^(.+):(\d{4}-\d{2}-\d{2}):(\d{2}:\d{2})$/);
    if (!m) {
      await bot.sendMessage(chatId, 'Ошибка данных. Начните снова.');
      return;
    }
    const [, serviceId, date, time] = m;
    await startBooking(bot, chatId, { serviceId, date, time });
    return;
  }

  // booking flow
  if (data === 'b:start') {
    await startBooking(bot, chatId);
    return;
  }

  if (data === 'b:x') {
    flow.clearSession(chatId);
    await bot.sendMessage(chatId, 'Запись отменена. Вы всегда можете начать снова 🌸', {
      reply_markup: flow.mainKeyboard(isAdmin(chatId, username)),
    });
    return;
  }

  if (data.startsWith('b:s:')) {
    const serviceId = data.slice(4);
    const s = flow.getService(serviceId);
    if (!s) {
      await bot.sendMessage(chatId, 'Услуга не найдена.');
      return;
    }
    const draft = flow.getSession(chatId) || {
      step: 'service',
      clientName: '',
      phone: '',
    };
    draft.serviceId = serviceId;
    draft.masterId = null;
    draft.date = null;
    draft.time = null;

    const masters = flow.mastersForService(serviceId);
    if (masters.length === 1) {
      draft.masterId = masters[0].id;
      draft.step = 'date';
      flow.setSession(chatId, draft);
      await bot.sendMessage(
        chatId,
        `💅 *${s.name}*\n${formatPrice(s.price)} · ${flow.formatDuration(s.duration)}\n\nВыберите дату 🌸`,
        {
          parse_mode: 'Markdown',
          reply_markup: flow.datesKeyboard(),
        }
      );
      return;
    }
    draft.step = 'master';
    flow.setSession(chatId, draft);
    await bot.sendMessage(
      chatId,
      `💅 *${s.name}*\n\nВыберите мастера:`,
      {
        parse_mode: 'Markdown',
        reply_markup: flow.mastersKeyboard(serviceId),
      }
    );
    return;
  }

  if (data.startsWith('b:m:')) {
    const masterId = data.slice(4);
    const draft = flow.getSession(chatId);
    if (!draft?.serviceId) {
      await startBooking(bot, chatId);
      return;
    }
    draft.masterId = masterId;
    draft.step = 'date';
    flow.setSession(chatId, draft);
    await bot.sendMessage(chatId, '📅 Выберите дату 🌸', {
      reply_markup: flow.datesKeyboard(),
    });
    return;
  }

  if (data.startsWith('b:d:')) {
    const date = data.slice(4);
    const draft = flow.getSession(chatId);
    if (!draft?.serviceId || !draft?.masterId) {
      await startBooking(bot, chatId);
      return;
    }
    draft.date = date;
    draft.step = 'time';
    flow.setSession(chatId, draft);
    const slots = flow.getAvailableSlots(
      draft.masterId,
      date,
      draft.serviceId,
      getBookings()
    );
    if (!slots.length) {
      await bot.sendMessage(
        chatId,
        `😔 На ${flow.formatDateRu(date)} нет свободных мест.\nВыберите другую дату:`,
        { reply_markup: flow.datesKeyboard() }
      );
      return;
    }
    await bot.sendMessage(
      chatId,
      `💗 *${flow.formatDateRu(date)}*\n\nВыберите свободное время:`,
      {
        parse_mode: 'Markdown',
        reply_markup: flow.timesKeyboard(slots),
      }
    );
    return;
  }

  if (data.startsWith('b:t:')) {
    const time = data.slice(4);
    const draft = flow.getSession(chatId);
    if (!draft?.serviceId || !draft?.masterId || !draft?.date) {
      await startBooking(bot, chatId);
      return;
    }
    draft.time = time;
    draft.step = 'name';
    flow.setSession(chatId, draft);
    await bot.sendMessage(
      chatId,
      `Выбрано: *${flow.formatDateRu(draft.date)}* в *${time}* 🌸\n\nКак вас зовут? 💕`,
      { parse_mode: 'Markdown' }
    );
    return;
  }

  if (data === 'b:ok') {
    const draft = flow.getSession(chatId);
    if (!draft || draft.step !== 'confirm') {
      await bot.sendMessage(
        chatId,
        'Сессия устарела. Начните запись заново: «🌸 Записаться»'
      );
      return;
    }
    await finalizeBooking(bot, chatId, draft);
    return;
  }

  if (data === 'b:back:master') {
    const draft = flow.getSession(chatId);
    if (!draft?.serviceId) {
      await startBooking(bot, chatId);
      return;
    }
    const masters = flow.mastersForService(draft.serviceId);
    if (masters.length <= 1) {
      draft.step = 'service';
      flow.setSession(chatId, draft);
      await bot.sendMessage(chatId, 'Выберите услугу:', {
        reply_markup: flow.servicesKeyboard(),
      });
      return;
    }
    draft.step = 'master';
    flow.setSession(chatId, draft);
    await bot.sendMessage(chatId, 'Выберите мастера:', {
      reply_markup: flow.mastersKeyboard(draft.serviceId),
    });
    return;
  }

  if (data === 'b:back:date') {
    const draft = flow.getSession(chatId);
    if (!draft) {
      await startBooking(bot, chatId);
      return;
    }
    draft.step = 'date';
    flow.setSession(chatId, draft);
    await bot.sendMessage(chatId, 'Выберите дату 🌸', {
      reply_markup: flow.datesKeyboard(),
    });
    return;
  }
  } catch (err) {
    console.error('callback_query:', err.message);
    if (chatId) {
      try {
        await bot.sendMessage(
          chatId,
          'Ошибка обработки 🌸 Нажмите /start и попробуйте снова.'
        );
      } catch (_) {
        /* ignore */
      }
    }
  }
});

console.log('🌸 Lane Salon bot starting...');
