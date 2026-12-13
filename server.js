const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static("public"));

const rooms = new Map();
const MIN = 4, MAX = 20;

function code() {
  return Math.random().toString(36).slice(2, 6).toUpperCase();
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function rolePlan(n) {
  // Always one mafia at 4; add one for roughly every 5 players.
  const mafia = Math.max(1, Math.floor((n - 1) / 5));
  const roles = Array(mafia).fill("mafia");
  const specials = ["doctor", "detective", "guard", "traitor", "jester"];
  let count = n - mafia;
  // Add special roles gradually; remaining seats are citizens.
  const specialCount = Math.min(specials.length, Math.max(1, Math.floor((n - 3) / 2)));
  roles.push(...specials.slice(0, specialCount));
  while (roles.length < n) roles.push("citizen");
  return shuffle(roles.slice(0, n));
}
const roleNames = {
  mafia: "المافيا", citizen: "مواطن", doctor: "الدكتور",
  detective: "المحقق", guard: "الحارس", traitor: "الخاين", jester: "المهرج"
};
function publicRoom(room) {
  return {
    code: room.code, host: room.host, phase: room.phase, round: room.round,
    players: [...room.players.values()].map(p => ({
      id: p.id, name: p.name, alive: p.alive, isHost: p.id === room.host,
      connected: p.connected
    })),
    taskDone: room.taskDone, taskTotal: room.taskTotal,
    message: room.message, winner: room.winner
  };
}
function emitRoom(room) { io.to(room.code).emit("room:update", publicRoom(room)); }
function privateRole(room, player) {
  if (player.role) io.to(player.id).emit("game:role", {
    role: player.role, roleName: roleNames[player.role],
    allies: [...room.players.values()].filter(p => p.role === "mafia" && p.id !== player.id).map(p => p.name),
    objective: ({
      mafia: "تعاون مع المافيا وحاول أن تتفوقوا على بقية اللاعبين.",
      traitor: "ساعد المافيا سراً، لكن لا يعرفون هويتك.",
      doctor: "اختر لاعباً لتحميه كل ليلة.",
      detective: "اختر لاعباً لتعرف إن كان من المافيا.",
      guard: "احرس لاعباً كل ليلة؛ لا يمكنك حراسة الشخص نفسه ليلتين متتاليتين.",
      jester: "هدفك أن يتم إخراجك بالتصويت النهاري.",
      citizen: "أنجز المهام وشارك في النقاش لكشف المافيا."
    })[player.role]
  });
}
function winCheck(room) {
  const alive = [...room.players.values()].filter(p => p.alive);
  const mafia = alive.filter(p => p.role === "mafia").length;
  const town = alive.length - mafia;
  if ([...room.players.values()].some(p => p.role === "jester" && !p.alive && p.outByVote)) {
    room.winner = "jester"; room.phase = "ended"; room.message = "المهرج فاز بالخدعة!";
  } else if (mafia === 0) {
    room.winner = "town"; room.phase = "ended"; room.message = "فاز المواطنون! تم كشف المافيا.";
  } else if (mafia >= town) {
    room.winner = "mafia"; room.phase = "ended"; room.message = "فازت المافيا بالسيطرة على المدينة.";
  }
}
function startGame(room) {
  const players = [...room.players.values()];
  const roles = rolePlan(players.length);
  players.forEach((p, i) => {
    p.role = roles[i]; p.alive = true; p.outByVote = false; p.lastGuard = null;
    p.nightChoice = null; p.vote = null;
  });
  room.phase = "night"; room.round = 1; room.taskDone = 0;
  room.taskTotal = Math.max(5, players.length * 2);
  room.message = "حلّ الليل على المدينة..."; room.winner = null;
  room.nightActions = {}; room.votes = {};
  players.forEach(p => privateRole(room, p));
  emitRoom(room);
}
function resolveNight(room) {
  const alive = [...room.players.values()].filter(p => p.alive);
  const actions = room.nightActions;
  const mafiaTargets = Object.values(actions).filter(a => a.kind === "mafia").map(a => a.target);
  const target = mafiaTargets.length ? mafiaTargets[Math.floor(Math.random() * mafiaTargets.length)] : null;
  const doctor = Object.values(actions).find(a => a.kind === "doctor");
  const guard = Object.values(actions).find(a => a.kind === "guard");
  const protectedIds = new Set([doctor?.target, guard?.target].filter(Boolean));
  if (target && !protectedIds.has(target)) {
    const victim = room.players.get(target);
    if (victim && victim.alive) victim.alive = false;
  }
  const detective = Object.entries(actions).find(([, a]) => a.kind === "detective");
  if (detective) {
    const [sid, a] = detective;
    const who = room.players.get(a.target);
    const asker = room.players.get(sid);
    if (who && asker) io.to(sid).emit("game:clue", {
      text: who.role === "mafia" ? `${who.name}: نتيجة التحقيق تشير إلى أنه من المافيا.` : `${who.name}: لم يظهر أنه من المافيا.`
    });
  }
  room.phase = "day";
  room.message = target && protectedIds.has(target)
    ? "مرّت الليلة بسلام! يبدو أن أحداً تلقّى حماية."
    : target ? "انتهت الليلة، وهناك مقعد فارغ في المدينة." : "انتهت الليلة بسلام.";
  room.players.forEach(p => { p.vote = null; p.nightChoice = null; });
  room.nightActions = {};
  winCheck(room);
  emitRoom(room);
}
function resolveVotes(room) {
  const tally = {};
  for (const p of room.players.values()) if (p.alive && p.vote) tally[p.vote] = (tally[p.vote] || 0) + 1;
  const entries = Object.entries(tally).sort((a,b) => b[1]-a[1]);
  if (entries.length && (!entries[1] || entries[0][1] > entries[1][1])) {
    const out = room.players.get(entries[0][0]);
    if (out && out.alive) { out.alive = false; out.outByVote = true; room.message = `تم التصويت على ${out.name} وإخراجه من المدينة.`; }
  } else room.message = "انتهى التصويت بالتعادل؛ لم يخرج أحد.";
  winCheck(room);
  if (room.phase !== "ended") { room.phase = "night"; room.round++; room.message += " استعدوا لليل جديد."; }
  room.players.forEach(p => p.vote = null);
  room.votes = {};
  emitRoom(room);
}

io.on("connection", socket => {
  socket.on("room:create", ({name}, cb) => {
    const clean = String(name || "").trim().slice(0, 18);
    if (!clean) return cb?.({error:"اكتب اسمك أولاً."});
    let c; do { c = code(); } while (rooms.has(c));
    const room = {code:c, host:socket.id, players:new Map(), phase:"lobby", round:0,
      taskDone:0, taskTotal:0, message:"بانتظار اللاعبين...", winner:null, nightActions:{}, votes:{}};
    room.players.set(socket.id, {id:socket.id,name:clean,alive:true,connected:true});
    rooms.set(c, room); socket.join(c); socket.data.room = c;
    cb?.({code:c}); emitRoom(room);
  });
  socket.on("room:join", ({code:c,name}, cb) => {
    c = String(c || "").trim().toUpperCase();
    const room = rooms.get(c), clean = String(name || "").trim().slice(0,18);
    if (!room) return cb?.({error:"رمز الغرفة غير صحيح."});
    if (!clean) return cb?.({error:"اكتب اسمك أولاً."});
    if (room.phase !== "lobby") return cb?.({error:"بدأت الجولة بالفعل."});
    if (room.players.size >= MAX) return cb?.({error:"الغرفة ممتلئة (20 لاعباً)."});
    if ([...room.players.values()].some(p => p.name.toLowerCase() === clean.toLowerCase())) return cb?.({error:"الاسم مستخدم في هذه الغرفة."});
    room.players.set(socket.id,{id:socket.id,name:clean,alive:true,connected:true});
    socket.join(c); socket.data.room = c; cb?.({ok:true}); emitRoom(room);
  });
  socket.on("game:start", () => {
    const room = rooms.get(socket.data.room);
    if (!room || room.host !== socket.id) return;
    if (room.players.size < MIN || room.players.size > MAX || room.phase !== "lobby") return;
    startGame(room);
  });
  socket.on("task:complete", () => {
    const room = rooms.get(socket.data.room), p = room?.players.get(socket.id);
    if (!room || !p || !p.alive || room.phase !== "day" || p.role !== "citizen") return;
    if (room.taskDone < room.taskTotal) room.taskDone++;
    if (room.taskDone >= room.taskTotal) room.message = "اكتملت مهام المدينة! المواطنون يقتربون من الفوز.";
    emitRoom(room);
    if (room.taskDone >= room.taskTotal) { room.winner = "town"; room.phase = "ended"; room.message = "فاز المواطنون بإكمال جميع المهام!"; emitRoom(room); }
  });
  socket.on("night:action", ({target}, cb) => {
    const room = rooms.get(socket.data.room), p = room?.players.get(socket.id), t = room?.players.get(target);
    if (!room || room.phase !== "night" || !p?.alive || !t?.alive || p.id === t.id) return cb?.({error:"اختيار غير صالح."});
    const kinds = {mafia:"mafia",traitor:"mafia",doctor:"doctor",detective:"detective",guard:"guard"};
    const kind = kinds[p.role];
    if (!kind) return cb?.({error:"دورك لا يملك حركة ليلية."});
    if (p.role === "guard" && p.lastGuard === target) return cb?.({error:"لا يمكنك حراسة الشخص نفسه ليلتين متتاليتين."});
    room.nightActions[p.id] = {kind,target};
    if (p.role === "guard") p.lastGuard = target;
    cb?.({ok:true});
    const required = [...room.players.values()].filter(x => x.alive && kinds[x.role]);
    if (required.every(x => room.nightActions[x.id])) resolveNight(room);
  });
  socket.on("vote:cast", ({target}, cb) => {
    const room = rooms.get(socket.data.room), p = room?.players.get(socket.id), t = room?.players.get(target);
    if (!room || room.phase !== "day" || !p?.alive || !t?.alive || p.id === t.id) return cb?.({error:"اختيار غير صالح."});
    p.vote = target; room.votes[p.id] = target; cb?.({ok:true});
    const alive = [...room.players.values()].filter(x => x.alive);
    if (alive.every(x => x.vote)) resolveVotes(room); else emitRoom(room);
  });
  socket.on("disconnect", () => {
    const room = rooms.get(socket.data.room); if (!room) return;
    const p = room.players.get(socket.id);
    if (p) p.connected = false;
    if (room.phase === "lobby" && p) room.players.delete(socket.id);
    if (room.host === socket.id && room.players.size) room.host = [...room.players.keys()][0];
    if (!room.players.size) rooms.delete(room.code); else emitRoom(room);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`THE CITY running on port ${PORT}`));
