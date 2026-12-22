import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";

const BOT_TOKEN = process.env.BOT_TOKEN;
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const ROOMS_FILE = path.join(DATA_DIR, "rooms.json");

if (!BOT_TOKEN) {
  throw new Error("Set BOT_TOKEN in environment variables");
}

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,X-Telegram-Init-Data");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

function serializeRooms(roomsMap) {
  const list = [];
  for (const room of roomsMap.values()) {
    list.push({
      id: room.id,
      title: room.title,
      ownerId: room.ownerId,
      status: room.status,
      members: [...room.members.values()],
      assignments: [...room.assignments.entries()],
    });
  }
  return list;
}

function deserializeRooms(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;

  for (const item of list) {
    if (!item?.id) continue;
    const members = new Map();
    for (const m of item.members || []) {
      members.set(Number(m.id), {
        id: Number(m.id),
        name: String(m.name || ""),
        username: String(m.username || ""),
        wishlist: String(m.wishlist || ""),
      });
    }
    const assignments = new Map();
    for (const pair of item.assignments || []) {
      if (Array.isArray(pair) && pair.length === 2) {
        assignments.set(Number(pair[0]), Number(pair[1]));
      }
    }
    map.set(String(item.id), {
      id: String(item.id),
      title: String(item.title || "Тайный Санта"),
      ownerId: Number(item.ownerId),
      status: item.status === "drawn" ? "drawn" : "open",
      members,
      assignments,
    });
  }
  return map;
}

function loadRooms() {
  try {
    if (!fs.existsSync(ROOMS_FILE)) {
      return new Map();
    }
    const raw = fs.readFileSync(ROOMS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return deserializeRooms(parsed);
  } catch (err) {
    console.warn("Failed to load rooms.json, starting empty:", err.message);
    return new Map();
  }
}

let saveQueue = Promise.resolve();

function saveRooms() {
  const payload = JSON.stringify(serializeRooms(rooms), null, 2);
  saveQueue = saveQueue
    .then(async () => {
      await fs.promises.mkdir(DATA_DIR, { recursive: true });
      const tmpFile = `${ROOMS_FILE}.tmp`;
      await fs.promises.writeFile(tmpFile, payload, "utf8");
      await fs.promises.rename(tmpFile, ROOMS_FILE);
    })
    .catch((err) => {
      console.error("Failed to save rooms.json:", err.message);
    });
  return saveQueue;
}

const rooms = loadRooms();

function verifyInitData(initData, botToken, maxAgeSec = 86400) {
  if (!initData || typeof initData !== "string") return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;

  const authDate = Number(params.get("auth_date") || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || nowSec - authDate > maxAgeSec) return null;

  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(botToken)
    .digest();

  const computedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  const hashBuf = Buffer.from(hash, "hex");
  const compBuf = Buffer.from(computedHash, "hex");
  if (hashBuf.length !== compBuf.length) return null;
  if (!crypto.timingSafeEqual(hashBuf, compBuf)) return null;

  const userRaw = params.get("user");
  if (!userRaw) return null;

  return {
    user: JSON.parse(userRaw),
    startParam: params.get("start_param") || null,
  };
}

function requireTelegramUser(req, res, next) {
  const initData = req.header("X-Telegram-Init-Data") || req.body?.initData;
  const verified = verifyInitData(initData, BOT_TOKEN);
  if (!verified) {
    return res.status(401).json({ error: "Invalid or expired initData" });
  }
  req.tgUser = verified.user;
  req.startParam = verified.startParam;
  next();
}

function drawCircleAssignments(memberIds) {
  const shuffled = [...memberIds];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const assignments = new Map();
  for (let i = 0; i < shuffled.length; i++) {
    const giver = shuffled[i];
    const receiver = shuffled[(i + 1) % shuffled.length];
    assignments.set(giver, receiver);
  }
  return assignments;
}

async function sendTelegramMessage(chatId, text) {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    console.warn(`Failed to message ${chatId}: ${errText}`);
  }
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

app.get("/health", (req, res) => {
  res.json({ ok: true, roomsCount: rooms.size });
});

app.post("/api/rooms", requireTelegramUser, async (req, res) => {
  const roomId = crypto.randomBytes(6).toString("hex");
  const title = String(req.body?.title || "Тайный Санта").slice(0, 80);
  const creator = req.tgUser;

  const room = {
    id: roomId,
    title,
    ownerId: creator.id,
    status: "open",
    members: new Map([
      [
        creator.id,
        {
          id: creator.id,
          name: [creator.first_name, creator.last_name].filter(Boolean).join(" "),
          username: creator.username || "",
          wishlist: "",
        },
      ],
    ]),
    assignments: new Map(),
  };

  rooms.set(roomId, room);
  await saveRooms();

  res.status(201).json({
    roomId,
    title: room.title,
    status: room.status,
  });
});

app.post("/api/rooms/:roomId/join", requireTelegramUser, async (req, res) => {
  const room = rooms.get(req.params.roomId);
  if (!room) return res.status(404).json({ error: "Room not found" });

  const u = req.tgUser;
  const existing = room.members.get(u.id);

  if (!existing && room.status !== "open") {
    return res.status(409).json({ error: "Draw already completed" });
  }

  const wishlist =
    typeof req.body?.wishlist === "string"
      ? req.body.wishlist.slice(0, 500)
      : existing?.wishlist || "";

  room.members.set(u.id, {
    id: u.id,
    name: existing?.name || [u.first_name, u.last_name].filter(Boolean).join(" "),
    username: u.username || existing?.username || "",
    wishlist,
  });

  await saveRooms();

  res.json({
    roomId: room.id,
    title: room.title,
    status: room.status,
    members: [...room.members.values()].map(({ id, name, username, wishlist: w }) => ({
      id,
      name,
      username,
      wishlist: w,
    })),
  });
});

app.post("/api/rooms/:roomId/draw", requireTelegramUser, async (req, res) => {
  const room = rooms.get(req.params.roomId);
  if (!room) return res.status(404).json({ error: "Room not found" });
  if (room.ownerId !== req.tgUser.id) {
    return res.status(403).json({ error: "Only room owner can start draw" });
  }
  if (room.status === "drawn") {
    return res.status(409).json({ error: "Already drawn" });
  }

  const memberIds = [...room.members.keys()];
  if (memberIds.length < 3) {
    return res.status(400).json({ error: "Need at least 3 participants" });
  }

  room.assignments = drawCircleAssignments(memberIds);
  room.status = "drawn";
  await saveRooms();

  for (const [giverId, receiverId] of room.assignments.entries()) {
    const receiver = room.members.get(receiverId);
    const handle = receiver.username ? ` (@${receiver.username})` : "";
    const wishPart = receiver.wishlist
      ? `\n<b>Вишлист:</b> ${escapeHtml(receiver.wishlist)}`
      : "";
    await sendTelegramMessage(
      giverId,
      `🎄 Жеребьёвка в комнате <b>${escapeHtml(room.title)}</b> завершена!\n` +
        `Вы дарите подарок: <b>${escapeHtml(receiver.name)}</b>${handle}${wishPart}`
    );
  }

  res.json({ ok: true, status: room.status });
});

app.get("/api/rooms/:roomId/my-target", requireTelegramUser, (req, res) => {
  const room = rooms.get(req.params.roomId);
  if (!room) return res.status(404).json({ error: "Room not found" });

  if (!room.members.has(req.tgUser.id)) {
    return res.status(403).json({ error: "Not a room member" });
  }
  if (room.status !== "drawn") {
    return res.status(409).json({ error: "Draw has not started yet" });
  }

  const targetId = room.assignments.get(req.tgUser.id);
  const target = room.members.get(targetId);
  if (!target) return res.status(404).json({ error: "Target not found" });

  res.json({
    target: {
      id: target.id,
      name: target.name,
      username: target.username,
      wishlist: target.wishlist,
    },
  });
});

app.post("/bot/webhook", async (req, res) => {
  const msg = req.body?.message;
  if (!msg?.chat?.id || !msg?.text) {
    return res.sendStatus(200);
  }

  const text = msg.text.trim();
  const chatId = msg.chat.id;

  if (text.startsWith("/start")) {
    const parts = text.split(/\s+/);
    const payload = parts[1] || "";

    if (payload.startsWith("room_")) {
      const roomId = payload.slice(5);
      await sendTelegramMessage(
        chatId,
        `Вас пригласили в комнату <b>Тайного Санты</b> (<code>${escapeHtml(roomId)}</code>).\n` +
          `Откройте Mini App через кнопку меню бота или ссылку приложения.`
      );
    } else {
      await sendTelegramMessage(
        chatId,
        `Привет! Это <b>Тайный Санта</b>.\n` +
          `Откройте мини-приложение из меню бота, чтобы создать комнату или присоединиться по приглашению.`
      );
    }
  }

  res.sendStatus(200);
});

app.listen(PORT, () => {
  console.log(`Secret Santa backend listening on :${PORT}, rooms loaded: ${rooms.size}`);
});
