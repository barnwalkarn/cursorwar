const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3000;
const HOST = "0.0.0.0";
const MAX_PLAYERS = 5;

const rooms = new Map();

function createRoom(settings) {
  let code;

  do {
    code = crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code));

  const room = {
    code,
    hostId: null,
    players: new Map(),

    phase: "lobby",
    countdown: 0,
    round: 1,

    durationMs: settings.durationMs,
    endsAt: 0,

    createdAt: Date.now(),

    timer: null,
    countdownTimer: null,

    powerups: new Map(),
    powerupTimer: null
  };

  rooms.set(code, room);

  return room;
}

function send(ws, type, data = {}) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(
      JSON.stringify({
        type,
        ...data
      })
    );
  }
}

function broadcast(room, type, data = {}) {
  for (const p of room.players.values()) {
    send(p.ws, type, data);
  }
}

function snapshot(room) {
  return {
    phase: room.phase,
    countdown: room.countdown,
    round: room.round,

    hostId: room.hostId,

    endsAt: room.endsAt,
    durationMs: room.durationMs,

    players: [...room.players.values()].map(p => ({
      id: p.id,
      name: p.name,

      x: p.x,
      y: p.y,
      angle: p.angle,

      hp: p.hp,
      score: p.score,

      kills: p.kills,
      deaths: p.deaths,

      alive: p.alive,

      shieldUntil: p.shieldUntil || 0,
      damageUntil: p.damageUntil || 0,
      speedUntil: p.speedUntil || 0
    }))
  };
}

function sync(room) {
  const data = snapshot(room);

  data.powerups = [...room.powerups.values()];

  for (const p of room.players.values()) {
    send(p.ws, "state", data);
  }
}


/* =========================================================
   POWER UPS
========================================================= */

const POWERUP_TYPES = [
  "shield",
  "damage",
  "speed"
];

function spawnPowerup(room) {
  if (!room) return;

  if (room.phase !== "battle") return;

  // Maximum 7 visible powerups at once.
  if (room.powerups.size >= 7) return;

  const type =
    POWERUP_TYPES[
      Math.floor(Math.random() * POWERUP_TYPES.length)
    ];

  const powerup = {
    id: crypto.randomUUID(),

    type,

    // Spread across the arena.
    x: 45 + Math.random() * 910,
    y: 45 + Math.random() * 510
  };

  room.powerups.set(powerup.id, powerup);

  broadcast(room, "powerupSpawned", {
    powerup
  });
}

function startPowerups(room) {
  if (room.powerupTimer) {
    clearInterval(room.powerupTimer);
  }

  room.powerups.clear();

  // Start with 5 visible pickups.
  for (let i = 0; i < 5; i++) {
    spawnPowerup(room);
  }

  // Add another one every 5 seconds.
  room.powerupTimer = setInterval(() => {
    spawnPowerup(room);
  }, 5000);
}

function stopPowerups(room) {
  if (room.powerupTimer) {
    clearInterval(room.powerupTimer);
  }

  room.powerupTimer = null;
  room.powerups.clear();
}


/* =========================================================
   PLAYER SPAWN / RESPAWN
========================================================= */

function spawn(p) {
  // Server world coordinates.
  p.x = 100 + Math.random() * 800;
  p.y = 80 + Math.random() * 450;

  p.angle = Math.random() * Math.PI * 2;

  p.hp = 100;
  p.alive = true;
}


/* =========================================================
   COUNTDOWN
========================================================= */

function beginCountdown(room) {
  if (!room) return;

  if (room.countdownTimer) return;

  if (room.players.size < 2) {
    const host = room.players.get(room.hostId);

    if (host) {
      send(host.ws, "error", {
        message: "At least 2 players are required."
      });
    }

    return;
  }

  room.phase = "countdown";
  room.countdown = 3;
  room.endsAt = 0;

  for (const p of room.players.values()) {
    spawn(p);

    p.shieldUntil = 0;
    p.damageUntil = 0;
    p.speedUntil = 0;
  }

  // Immediately send countdown = 3.
  sync(room);

  let n = 3;

  room.countdownTimer = setInterval(() => {
    if (!rooms.has(room.code)) {
      clearInterval(room.countdownTimer);
      room.countdownTimer = null;
      return;
    }

    n -= 1;

    if (n <= 0) {
      clearInterval(room.countdownTimer);
      room.countdownTimer = null;

      room.countdown = 0;
      room.phase = "battle";

      room.endsAt =
        Date.now() + room.durationMs;

      startPowerups(room);

      sync(room);

      if (room.timer) {
        clearTimeout(room.timer);
      }

      room.timer = setTimeout(() => {
        finishMatch(room);
      }, room.durationMs);

    } else {
      room.countdown = n;

      sync(room);
    }

  }, 1000);
}


/* =========================================================
   MATCH
========================================================= */

function startMatch(room) {
  room.round = 1;

  // New match = scores reset.
  for (const p of room.players.values()) {
    p.score = 0;
    p.kills = 0;
    p.deaths = 0;
  }

  beginCountdown(room);
}

function startNewMatch(room) {
  room.round += 1;

  for (const p of room.players.values()) {
    p.score = 0;
    p.kills = 0;
    p.deaths = 0;
  }

  beginCountdown(room);
}

function finishMatch(room) {
  if (!rooms.has(room.code)) return;

  if (room.phase !== "battle") return;

  room.phase = "finished";
  room.endsAt = 0;

  stopPowerups(room);

  // Preserve final scores.
  sync(room);

  broadcast(room, "matchFinished", {
    leaderboard: leaderboard(room),
    round: room.round
  });
}

function leaderboard(room) {
  return [...room.players.values()]
    .sort((a, b) =>
      b.score - a.score ||
      b.kills - a.kills ||
      a.deaths - b.deaths
    )
    .map((p, i) => ({
      rank: i + 1,

      id: p.id,
      name: p.name,

      score: p.score,

      kills: p.kills,
      deaths: p.deaths
    }));
}


/* =========================================================
   EMPTY ROOM CLEANUP
========================================================= */

function removeEmptyRoom(room) {
  if (room.players.size !== 0) return;

  if (room.timer) {
    clearTimeout(room.timer);
  }

  if (room.countdownTimer) {
    clearInterval(room.countdownTimer);
  }

  if (room.powerupTimer) {
    clearInterval(room.powerupTimer);
  }

  rooms.delete(room.code);
}


/* =========================================================
   HTTP SERVER
========================================================= */

const server = http.createServer((req, res) => {
  let requestPath =
    decodeURIComponent(
      (req.url || "/").split("?")[0]
    );

  if (requestPath === "/") {
    requestPath = "/index.html";
  }

  const publicRoot =
    path.resolve(__dirname, "public");

  const file =
    path.resolve(
      publicRoot,
      "." + requestPath
    );

  // Prevent path traversal.
  if (!file.startsWith(publicRoot + path.sep)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, {
        "Content-Type": "text/plain"
      });

      return res.end("Not found");
    }

    const ext =
      path.extname(file).toLowerCase();

    const type =
      ext === ".html"
        ? "text/html; charset=utf-8"
        : ext === ".js"
          ? "text/javascript; charset=utf-8"
          : ext === ".css"
            ? "text/css; charset=utf-8"
            : "application/octet-stream";

    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store"
    });

    res.end(data);
  });
});


/* =========================================================
   WEBSOCKET SERVER
========================================================= */

const wss =
  new WebSocket.Server({
    server
  });

wss.on("connection", ws => {
  let player = null;
  let room = null;

  send(ws, "serverReady");

  ws.on("message", raw => {
    let msg;

    try {
      msg = JSON.parse(
        raw.toString()
      );
    } catch {
      return send(ws, "error", {
        message: "Invalid message."
      });
    }


    /* =====================================================
       CREATE ROOM
    ===================================================== */

    if (msg.type === "create") {
      if (player) return;

      const minutes =
        Number(msg.minutes);

      if (
        !Number.isFinite(minutes) ||
        minutes <= 0 ||
        minutes > 120
      ) {
        return send(ws, "error", {
          message: "Invalid match duration."
        });
      }

      room = createRoom({
        durationMs:
          Math.round(minutes * 60 * 1000)
      });

      player = {
        id: crypto.randomUUID(),

        name:
          String(
            msg.name || "Player"
          )
            .trim()
            .slice(0, 16) ||
          "Player",

        x: 150,
        y: 150,

        angle: 0,

        hp: 100,

        score: 0,
        kills: 0,
        deaths: 0,

        alive: true,

        shieldUntil: 0,
        damageUntil: 0,
        speedUntil: 0,

        ws
      };

      room.hostId = player.id;

      room.players.set(
        player.id,
        player
      );

      send(ws, "created", {
        room: room.code,
        id: player.id,
        host: true,
        durationMs: room.durationMs
      });

      sync(room);

      return;
    }


    /* =====================================================
       JOIN ROOM
    ===================================================== */

    if (msg.type === "join") {
      if (player) return;

      const code =
        String(msg.room || "")
          .trim()
          .toUpperCase();

      room = rooms.get(code);

      if (!room) {
        return send(ws, "error", {
          message:
            "Room not found. Check the room code."
        });
      }

      if (room.phase !== "lobby") {
        return send(ws, "error", {
          message:
            "This match has already started."
        });
      }

      if (
        room.players.size >= MAX_PLAYERS
      ) {
        return send(ws, "error", {
          message:
            "Room is full. Maximum 5 players."
        });
      }

      player = {
        id: crypto.randomUUID(),

        name:
          String(
            msg.name || "Player"
          )
            .trim()
            .slice(0, 16) ||
          "Player",

        x:
          150 +
          Math.random() * 700,

        y:
          100 +
          Math.random() * 400,

        angle: 0,

        hp: 100,

        score: 0,
        kills: 0,
        deaths: 0,

        alive: true,

        shieldUntil: 0,
        damageUntil: 0,
        speedUntil: 0,

        ws
      };

      room.players.set(
        player.id,
        player
      );

      send(ws, "joined", {
        room: room.code,
        id: player.id,

        host:
          player.id === room.hostId,

        durationMs:
          room.durationMs
      });

      sync(room);

      return;
    }


    /* =====================================================
       REQUIRE ROOM
    ===================================================== */

    if (!player || !room) {
      return send(ws, "error", {
        message:
          "Create or join a room first."
      });
    }


    /* =====================================================
       HOST START
    ===================================================== */

    if (msg.type === "start") {
      if (player.id !== room.hostId) {
        return send(ws, "error", {
          message:
            "Only the host can start the match."
        });
      }

      if (room.phase !== "lobby") {
        return;
      }

      startMatch(room);

      return;
    }


    /* =====================================================
       PLAYER MOVEMENT
       
       IMPORTANT SMOOTHING FIX:
       The movement update is NOT sent back to
       the player who generated it.
       
       This prevents the player's own locally
       predicted position from being overwritten
       by a delayed server packet.
    ===================================================== */

    if (msg.type === "input") {
      if (room.phase !== "battle") {
        return;
      }

      player.x =
        clamp(
          msg.x,
          20,
          2000,
          player.x
        );

      player.y =
        clamp(
          msg.y,
          20,
          1200,
          player.y
        );

      player.angle =
        finite(msg.angle)
          ? Number(msg.angle)
          : player.angle;

      // The client cannot modify:
      // hp
      // score
      // kills
      // deaths

      const update = {
        id: player.id,

        x: player.x,
        y: player.y,

        angle: player.angle,

        hp: player.hp,

        score: player.score,

        kills: player.kills,
        deaths: player.deaths,

        alive: player.alive,

        shieldUntil:
          player.shieldUntil || 0,

        damageUntil:
          player.damageUntil || 0,

        speedUntil:
          player.speedUntil || 0
      };

      // Send ONLY to other players.
      for (const p of room.players.values()) {
        if (p.id === player.id) {
          continue;
        }

        send(
          p.ws,
          "playerUpdate",
          update
        );
      }

      return;
    }


    /* =====================================================
       SHOOT
    ===================================================== */

    if (msg.type === "shot") {
      if (
        room.phase !== "battle" ||
        !player.alive
      ) {
        return;
      }

      broadcast(room, "shot", {
        id: player.id,

        x: Number(msg.x),
        y: Number(msg.y),

        vx: Number(msg.vx),
        vy: Number(msg.vy),

        enhanced:
          (player.damageUntil || 0) >
          Date.now()
      });

      return;
    }


    /* =====================================================
       HIT
    ===================================================== */

    if (msg.type === "hit") {
      if (
        room.phase !== "battle" ||
        !player.alive
      ) {
        return;
      }

      const victim =
        room.players.get(
          String(msg.victim)
        );

      if (
        !victim ||
        !victim.alive ||
        victim.id === player.id
      ) {
        return;
      }

      let damage =
        Math.max(
          1,
          Math.min(
            100,
            Number(msg.damage) || 34
          )
        );

      const now = Date.now();

      // Protection booster:
      // 50% damage reduction.
      if (
        (victim.shieldUntil || 0) >
        now
      ) {
        damage *= 0.5;
      }

      // Blast booster:
      // 50% additional damage.
      if (
        (player.damageUntil || 0) >
        now
      ) {
        damage *= 1.5;
      }

      victim.hp =
        Math.max(
          0,
          victim.hp - damage
        );

      if (victim.hp === 0) {
        victim.alive = false;

        victim.deaths += 1;

        player.kills += 1;
        player.score += 50;


        /* ===============================================
           PLAYER KILLED

           Match continues.
           Player will respawn.
        =============================================== */

        broadcast(
          room,
          "playerKilled",
          {
            victimId: victim.id,

            killerId: player.id,

            killerName:
              player.name,

            victimName:
              victim.name,

            respawnMs: 1800
          }
        );

        sync(room);


        /* ===============================================
           RESPAWN AFTER 1.8 SECONDS
        =============================================== */

        setTimeout(() => {
          if (
            !rooms.has(room.code) ||
            room.phase !== "battle"
          ) {
            return;
          }

          if (
            !room.players.has(victim.id)
          ) {
            return;
          }

          spawn(victim);

          broadcast(
            room,
            "respawn",
            {
              id: victim.id,

              x: victim.x,
              y: victim.y,

              angle: victim.angle,

              hp: victim.hp,

              alive: victim.alive
            }
          );

          sync(room);

        }, 1800);

      } else {
        sync(room);
      }

      return;
    }


    /* =====================================================
       POWER-UP COLLECTION
    ===================================================== */

    if (
      msg.type ===
      "collectPowerup"
    ) {
      if (
        room.phase !== "battle" ||
        !player.alive
      ) {
        return;
      }

      const powerup =
        room.powerups.get(
          String(msg.id)
        );

      if (!powerup) {
        return;
      }

      const dx =
        player.x -
        powerup.x;

      const dy =
        player.y -
        powerup.y;

      // Server validates the distance.
      if (
        Math.hypot(dx, dy) >
        48
      ) {
        return;
      }

      // Remove pickup immediately.
      room.powerups.delete(
        powerup.id
      );

      const duration = 10000;
      const now = Date.now();

      if (powerup.type === "shield") {
        player.shieldUntil =
          now + duration;
      }

      if (powerup.type === "damage") {
        player.damageUntil =
          now + duration;
      }

      if (powerup.type === "speed") {
        player.speedUntil =
          now + duration;
      }

      broadcast(
        room,
        "powerupCollected",
        {
          id: powerup.id,

          playerId:
            player.id,

          playerName:
            player.name,

          type:
            powerup.type,

          x: powerup.x,
          y: powerup.y,

          durationMs:
            duration,

          shieldUntil:
            player.shieldUntil,

          damageUntil:
            player.damageUntil,

          speedUntil:
            player.speedUntil
        }
      );

      sync(room);

      return;
    }


    /* =====================================================
       HOST STARTS NEW MATCH
    ===================================================== */

    if (msg.type === "newMatch") {
      if (player.id !== room.hostId) {
        return send(ws, "error", {
          message:
            "Only the host can start a new match."
        });
      }

      if (room.phase !== "finished") {
        return;
      }

      startNewMatch(room);

      return;
    }
  });


  /* =======================================================
     DISCONNECT
  ======================================================= */

  ws.on("close", () => {
    if (!player || !room) {
      return;
    }

    const wasHost =
      player.id === room.hostId;

    room.players.delete(
      player.id
    );

    // Transfer host to another player.
    if (
      wasHost &&
      room.players.size > 0
    ) {
      room.hostId =
        room.players
          .keys()
          .next()
          .value;
    }

    if (room.players.size > 0) {
      sync(room);
    } else {
      removeEmptyRoom(room);
    }
  });
});


/* =========================================================
   HELPERS
========================================================= */

function finite(v) {
  return Number.isFinite(
    Number(v)
  );
}

function clamp(
  v,
  min,
  max,
  fallback
) {
  const n = Number(v);

  if (!Number.isFinite(n)) {
    return fallback;
  }

  return Math.max(
    min,
    Math.min(max, n)
  );
}


/* =========================================================
   ROOM CLEANUP
========================================================= */

setInterval(() => {
  for (
    const [code, room]
    of rooms
  ) {
    if (
      room.players.size === 0 ||
      Date.now() -
        room.createdAt >
        2 * 60 * 60 * 1000
    ) {
      if (room.timer) {
        clearTimeout(
          room.timer
        );
      }

      if (room.countdownTimer) {
        clearInterval(
          room.countdownTimer
        );
      }

      if (room.powerupTimer) {
        clearInterval(
          room.powerupTimer
        );
      }

      rooms.delete(code);
    }
  }
}, 60000);


/* =========================================================
   START SERVER
========================================================= */

server.listen(
  PORT,
  HOST,
  () => {
    console.log(
      "======================================"
    );

    console.log(
      "        NEON ARENA SERVER READY"
    );

    console.log(
      "======================================"
    );

    console.log(
      `Local: http://localhost:${PORT}`
    );

    console.log(
      `LAN:   http://YOUR-PC-IP:${PORT}`
    );

    console.log(
      "======================================"
    );
  }
);