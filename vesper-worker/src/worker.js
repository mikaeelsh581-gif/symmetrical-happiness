const MAX_HISTORY = 250;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return new Response('ok', {
        status: 200,
        headers: { 'Access-Control-Allow-Origin': '*' },
      });
    }

    if (url.pathname === '/api/verify-cf-token' && request.method === 'POST') {
      try {
        const body = await request.json();
        const token = (body.token || '').trim();
        if (!token) {
          return Response.json({ valid: false, status: 'empty', message: 'Token is empty' });
        }
        const cfResp = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
          headers: { Authorization: `Bearer ${token}` },
        });
        const cfJson = await cfResp.json();
        const valid = Boolean(cfJson.success);
        const status = cfJson?.result?.status || (valid ? 'active' : 'invalid');
        const message =
          cfJson?.messages?.[0]?.message ||
          cfJson?.errors?.[0]?.message ||
          (valid ? 'Token is active and valid' : 'Invalid Cloudflare API token');
        return Response.json({ valid, status, message });
      } catch (err) {
        return Response.json({ valid: false, status: 'error', message: String(err) });
      }
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }

      // Optional shared access token check (configured via `wrangler secret put VESPER_ACCESS_TOKEN`)
      if (env.VESPER_ACCESS_TOKEN) {
        const provided = url.searchParams.get('token') || '';
        if (provided !== env.VESPER_ACCESS_TOKEN) {
          return new Response('Unauthorized: invalid room token', { status: 401 });
        }
      }

      const roomCode = (url.searchParams.get('room') || 'VESPER-01').trim().toUpperCase();
      const id = env.VESPER_ROOM.idFromName(roomCode);
      const stub = env.VESPER_ROOM.get(id);
      return stub.fetch(request);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Vesper Cloudflare Relay is running. Connect via /ws.', { status: 200 });
  },
};

export class VesperRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Map(); // WebSocket -> { userId, displayName, roomCode }
    this.loaded = false;
    this.roomData = {
      peers: {},
      messages: [],
      schedules: [],
    };
  }

  async ensureLoaded() {
    if (this.loaded) return;
    const saved = await this.state.storage.get('room_data');
    if (saved && typeof saved === 'object') {
      this.roomData = {
        peers: saved.peers || {},
        messages: saved.messages || [],
        schedules: saved.schedules || [],
      };
      // Reset peers to offline until active sockets are verified
      for (const peer of Object.values(this.roomData.peers)) {
        peer.status = 'offline';
      }
    }
    this.loaded = true;
  }

  async persist() {
    await this.state.storage.put('room_data', this.roomData);
  }

  broadcast(packet) {
    const payload = JSON.stringify(packet);
    for (const ws of this.sessions.keys()) {
      try {
        ws.send(payload);
      } catch (_) {}
    }
  }

  async fetch(request) {
    await this.ensureLoaded();
    const url = new URL(request.url);
    const defaultRoom = (url.searchParams.get('room') || 'VESPER-01').trim().toUpperCase();

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    server.accept();
    this.sessions.set(server, {
      userId: null,
      displayName: 'Friend',
      roomCode: defaultRoom,
    });

    server.addEventListener('message', (event) => {
      this.state.waitUntil(this.handleMessage(server, event.data));
    });

    const onDisconnect = () => {
      this.state.waitUntil(this.handleDisconnect(server));
    };
    server.addEventListener('close', onDisconnect);
    server.addEventListener('error', onDisconnect);

    return new Response(null, { status: 101, webSocket: client });
  }

  async handleMessage(ws, raw) {
    await this.ensureLoaded();
    let packet;
    try {
      packet = JSON.parse(typeof raw === 'string' ? raw : '');
    } catch (_) {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON packet' }));
      return;
    }

    const meta = this.sessions.get(ws);
    if (!meta || !packet || !packet.type) return;

    const nowIso = new Date().toISOString();

    switch (packet.type) {
      case 'join': {
        const roomCode = (packet.room_code || meta.roomCode || 'VESPER-01').trim().toUpperCase();
        const userId = (packet.user_id || '').trim();
        const displayName = (packet.display_name || 'Friend').trim() || 'Friend';
        if (!userId) return;

        meta.roomCode = roomCode;
        meta.userId = userId;
        meta.displayName = displayName;

        const existing = this.roomData.peers[userId];
        const presence = existing
          ? {
              ...existing,
              display_name: displayName,
              status: existing.status === 'offline' ? 'online' : existing.status,
              last_seen: nowIso,
            }
          : {
              user_id: userId,
              display_name: displayName,
              status: 'online',
              location: 'At Desk',
              custom_note: '',
              return_at: null,
              last_seen: nowIso,
              updated_via_voice: false,
            };

        this.roomData.peers[userId] = presence;
        await this.persist();

        ws.send(
          JSON.stringify({
            type: 'room_snapshot',
            room_code: roomCode,
            peers: Object.values(this.roomData.peers),
            messages: this.roomData.messages,
            schedules: this.roomData.schedules,
          })
        );

        this.broadcast({ type: 'presence_changed', presence });
        break;
      }

      case 'send_message': {
        const body = (packet.body || '').trim();
        if (!body || !meta.userId) return;
        const msg = {
          id: crypto.randomUUID(),
          sender_id: meta.userId,
          sender_name: meta.displayName,
          body,
          timestamp: nowIso,
          read_by: [meta.userId],
        };
        this.roomData.messages.push(msg);
        if (this.roomData.messages.length > MAX_HISTORY) {
          this.roomData.messages = this.roomData.messages.slice(-MAX_HISTORY);
        }
        if (this.roomData.peers[meta.userId]) {
          this.roomData.peers[meta.userId].last_seen = nowIso;
        }
        await this.persist();
        this.broadcast({ type: 'message_received', message: msg });
        break;
      }

      case 'mark_read': {
        if (!meta.userId || !Array.isArray(packet.message_ids)) return;
        const updated = [];
        for (const msg of this.roomData.messages) {
          if (packet.message_ids.includes(msg.id) && !msg.read_by.includes(meta.userId)) {
            msg.read_by.push(meta.userId);
            updated.push(msg.id);
          }
        }
        if (updated.length > 0) {
          await this.persist();
          this.broadcast({
            type: 'messages_read',
            reader_id: meta.userId,
            message_ids: updated,
          });
        }
        break;
      }

      case 'typing': {
        if (!meta.userId) return;
        this.broadcast({
          type: 'peer_typing',
          user_id: meta.userId,
          display_name: meta.displayName,
          is_typing: Boolean(packet.is_typing),
        });
        break;
      }

      case 'update_presence': {
        if (!meta.userId) return;
        const presence = {
          user_id: meta.userId,
          display_name: meta.displayName,
          status: packet.status || 'online',
          location: (packet.location || '').trim(),
          custom_note: (packet.custom_note || '').trim(),
          return_at: packet.return_at || null,
          last_seen: nowIso,
          updated_via_voice: Boolean(packet.updated_via_voice),
        };
        this.roomData.peers[meta.userId] = presence;
        await this.persist();
        this.broadcast({ type: 'presence_changed', presence });
        break;
      }

      case 'create_schedule': {
        if (!meta.userId) return;
        const schedule = {
          id: crypto.randomUUID(),
          title: (packet.title || 'Synced Hangout').trim() || 'Synced Hangout',
          note: (packet.note || '').trim(),
          scheduled_for: packet.scheduled_for || nowIso,
          created_by: meta.userId,
          created_by_name: meta.displayName,
          status: 'pending',
          created_at: nowIso,
        };
        this.roomData.schedules.push(schedule);
        await this.persist();
        this.broadcast({ type: 'schedule_upserted', schedule });
        break;
      }

      case 'respond_schedule': {
        const sched = this.roomData.schedules.find((s) => s.id === packet.schedule_id);
        if (!sched) return;
        sched.status = packet.status || sched.status;
        if (packet.snooze_minutes && Number(packet.snooze_minutes) > 0) {
          const nextMs = new Date(sched.scheduled_for).getTime() + Number(packet.snooze_minutes) * 60000;
          sched.scheduled_for = new Date(nextMs).toISOString();
        }
        await this.persist();
        this.broadcast({ type: 'schedule_upserted', schedule: sched });
        break;
      }

      case 'cancel_schedule': {
        this.roomData.schedules = this.roomData.schedules.filter((s) => s.id !== packet.schedule_id);
        await this.persist();
        this.broadcast({ type: 'schedule_removed', schedule_id: packet.schedule_id });
        break;
      }

      case 'nudge': {
        if (!meta.userId) return;
        this.broadcast({
          type: 'nudge_received',
          from_user_id: meta.userId,
          from_name: meta.displayName,
          reason: (packet.reason || '').trim(),
          timestamp: nowIso,
        });
        break;
      }

      case 'heartbeat': {
        if (meta.userId && this.roomData.peers[meta.userId]) {
          this.roomData.peers[meta.userId].last_seen = nowIso;
        }
        break;
      }
    }
  }

  async handleDisconnect(ws) {
    const meta = this.sessions.get(ws);
    this.sessions.delete(ws);
    if (!meta || !meta.userId) return;

    // Check if user still has another open tab/device
    for (const other of this.sessions.values()) {
      if (other.userId === meta.userId) return;
    }

    if (this.roomData.peers[meta.userId]) {
      this.roomData.peers[meta.userId].status = 'offline';
      this.roomData.peers[meta.userId].last_seen = new Date().toISOString();
      await this.persist();
      this.broadcast({
        type: 'presence_changed',
        presence: this.roomData.peers[meta.userId],
      });
    }
  }
}
