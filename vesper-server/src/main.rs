mod protocol;

use std::{
    collections::HashMap,
    env,
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
};

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use chrono::{Duration, Utc};
use futures_util::{SinkExt, StreamExt};
use protocol::{
    ChatMessage, ClientPacket, PresenceStatus, ScheduleStatus, ServerPacket, SyncedSchedule,
    UserPresence,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, RwLock};
use tower_http::{
    cors::CorsLayer,
    services::ServeDir,
};
use tracing::{error, info, warn};
use uuid::Uuid;

const MAX_HISTORY: usize = 250;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PersistedRoom {
    peers: HashMap<String, UserPresence>,
    messages: Vec<ChatMessage>,
    schedules: Vec<SyncedSchedule>,
}

struct RoomRuntime {
    data: PersistedRoom,
    tx: broadcast::Sender<String>,
    active_connections: HashMap<String, usize>,
}

impl RoomRuntime {
    fn new(data: PersistedRoom) -> Self {
        let (tx, _) = broadcast::channel(256);
        Self {
            data,
            tx,
            active_connections: HashMap::new(),
        }
    }

    fn broadcast_packet(&self, packet: &ServerPacket) {
        if let Ok(json) = serde_json::to_string(packet) {
            let _ = self.tx.send(json);
        }
    }
}

struct AppState {
    rooms: RwLock<HashMap<String, RoomRuntime>>,
    storage_path: PathBuf,
}

impl AppState {
    fn load(storage_path: PathBuf) -> Self {
        let mut rooms = HashMap::new();
        if let Ok(raw) = std::fs::read_to_string(&storage_path) {
            if let Ok(saved) = serde_json::from_str::<HashMap<String, PersistedRoom>>(&raw) {
                for (code, mut room) in saved {
                    // Reset all loaded peers to Offline until they reconnect
                    for peer in room.peers.values_mut() {
                        peer.status = PresenceStatus::Offline;
                    }
                    rooms.insert(code, RoomRuntime::new(room));
                }
                info!("Loaded persisted state from {}", storage_path.display());
            }
        }
        Self {
            rooms: RwLock::new(rooms),
            storage_path,
        }
    }

    async fn persist(&self) {
        let snapshot: HashMap<String, PersistedRoom> = {
            let rooms = self.rooms.read().await;
            rooms
                .iter()
                .map(|(k, v)| (k.clone(), v.data.clone()))
                .collect()
        };
        if let Ok(json) = serde_json::to_string_pretty(&snapshot) {
            if let Err(err) = tokio::fs::write(&self.storage_path, json).await {
                warn!("Failed to persist state: {err}");
            }
        }
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            env::var("RUST_LOG").unwrap_or_else(|_| "vesper_server=info,tower_http=info".into()),
        )
        .init();

    let port: u16 = env::var("VESPER_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8787);
    let storage_path = PathBuf::from(
        env::var("VESPER_DATA_FILE").unwrap_or_else(|_| "vesper_data.json".to_string()),
    );
    let static_dir = env::var("VESPER_STATIC_DIR")
        .unwrap_or_else(|_| "../vesper-app/dist".to_string());

    let state = Arc::new(AppState::load(storage_path));

    let app = Router::new()
        .route("/ws", get(ws_handler))
        .route("/health", get(|| async { "ok" }))
        .route("/api/verify-cf-token", post(verify_cf_token_handler))
        .fallback_service(ServeDir::new(&static_dir))
        .layer(CorsLayer::permissive())
        .with_state(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    info!("Vesper relay server listening on http://{addr}");
    info!("WebSocket endpoint ready at ws://localhost:{port}/ws");

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind TCP listener");

    axum::serve(listener, app)
        .await
        .expect("Server exited unexpectedly");
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>) {
    let (mut ws_sender, mut ws_receiver) = socket.split();

    let mut current_room: Option<String> = None;
    let mut current_user_id: Option<String> = None;
    let mut current_display_name = String::from("User");
    let mut broadcast_task: Option<tokio::task::JoinHandle<()>> = None;

    let (direct_tx, mut direct_rx) = tokio::sync::mpsc::unbounded_channel::<String>();

    let writer_task = tokio::spawn(async move {
        while let Some(payload) = direct_rx.recv().await {
            if ws_sender.send(Message::Text(payload)).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = ws_receiver.next().await {
        let text = match msg {
            Message::Text(t) => t,
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) | Message::Binary(_) => continue,
        };

        let packet: ClientPacket = match serde_json::from_str(&text) {
            Ok(p) => p,
            Err(err) => {
                let err_pkt = ServerPacket::Error {
                    message: format!("Invalid packet: {err}"),
                };
                if let Ok(j) = serde_json::to_string(&err_pkt) {
                    let _ = direct_tx.send(j);
                }
                continue;
            }
        };

        match packet {
            ClientPacket::Join {
                room_code,
                user_id,
                display_name,
            } => {
                let normalized_room = room_code.trim().to_uppercase();
                if normalized_room.is_empty() || user_id.trim().is_empty() {
                    continue;
                }

                if let Some(handle) = broadcast_task.take() {
                    handle.abort();
                }

                current_room = Some(normalized_room.clone());
                current_user_id = Some(user_id.clone());
                current_display_name = if display_name.trim().is_empty() {
                    "Friend".to_string()
                } else {
                    display_name.trim().to_string()
                };

                let (snapshot_json, mut rx) = {
                    let mut rooms = state.rooms.write().await;
                    let room = rooms
                        .entry(normalized_room.clone())
                        .or_insert_with(|| RoomRuntime::new(PersistedRoom::default()));

                    *room.active_connections.entry(user_id.clone()).or_insert(0) += 1;

                    let now = Utc::now();
                    let presence = room
                        .data
                        .peers
                        .entry(user_id.clone())
                        .and_modify(|p| {
                            p.display_name = current_display_name.clone();
                            if p.status == PresenceStatus::Offline {
                                p.status = PresenceStatus::Online;
                            }
                            p.last_seen = now;
                        })
                        .or_insert_with(|| UserPresence {
                            user_id: user_id.clone(),
                            display_name: current_display_name.clone(),
                            status: PresenceStatus::Online,
                            location: "At Desk".to_string(),
                            custom_note: String::new(),
                            return_at: None,
                            last_seen: now,
                            updated_via_voice: false,
                        })
                        .clone();

                    room.broadcast_packet(&ServerPacket::PresenceChanged { presence });

                    let snapshot = ServerPacket::RoomSnapshot {
                        room_code: normalized_room.clone(),
                        peers: room.data.peers.values().cloned().collect(),
                        messages: room.data.messages.clone(),
                        schedules: room.data.schedules.clone(),
                    };

                    (
                        serde_json::to_string(&snapshot).unwrap_or_default(),
                        room.tx.subscribe(),
                    )
                };

                let _ = direct_tx.send(snapshot_json);

                let tx_clone = direct_tx.clone();
                broadcast_task = Some(tokio::spawn(async move {
                    while let Ok(payload) = rx.recv().await {
                        if tx_clone.send(payload).is_err() {
                            break;
                        }
                    }
                }));

                state.persist().await;
            }

            ClientPacket::SendMessage { body } => {
                let trimmed = body.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let (Some(room_code), Some(uid)) = (&current_room, &current_user_id) {
                    let msg_obj = ChatMessage {
                        id: Uuid::new_v4().to_string(),
                        sender_id: uid.clone(),
                        sender_name: current_display_name.clone(),
                        body: trimmed.to_string(),
                        timestamp: Utc::now(),
                        read_by: vec![uid.clone()],
                    };
                    {
                        let mut rooms = state.rooms.write().await;
                        if let Some(room) = rooms.get_mut(room_code) {
                            room.data.messages.push(msg_obj.clone());
                            if room.data.messages.len() > MAX_HISTORY {
                                let excess = room.data.messages.len() - MAX_HISTORY;
                                room.data.messages.drain(0..excess);
                            }
                            if let Some(peer) = room.data.peers.get_mut(uid) {
                                peer.last_seen = Utc::now();
                            }
                            room.broadcast_packet(&ServerPacket::MessageReceived {
                                message: msg_obj,
                            });
                        }
                    }
                    state.persist().await;
                }
            }

            ClientPacket::MarkRead { message_ids } => {
                if let (Some(room_code), Some(uid)) = (&current_room, &current_user_id) {
                    let mut updated = Vec::new();
                    {
                        let mut rooms = state.rooms.write().await;
                        if let Some(room) = rooms.get_mut(room_code) {
                            for msg in &mut room.data.messages {
                                if message_ids.contains(&msg.id) && !msg.read_by.contains(uid) {
                                    msg.read_by.push(uid.clone());
                                    updated.push(msg.id.clone());
                                }
                            }
                            if !updated.is_empty() {
                                room.broadcast_packet(&ServerPacket::MessagesRead {
                                    reader_id: uid.clone(),
                                    message_ids: updated,
                                });
                            }
                        }
                    }
                    state.persist().await;
                }
            }

            ClientPacket::Typing { is_typing } => {
                if let (Some(room_code), Some(uid)) = (&current_room, &current_user_id) {
                    let rooms = state.rooms.read().await;
                    if let Some(room) = rooms.get(room_code) {
                        room.broadcast_packet(&ServerPacket::PeerTyping {
                            user_id: uid.clone(),
                            display_name: current_display_name.clone(),
                            is_typing,
                        });
                    }
                }
            }

            ClientPacket::UpdatePresence {
                status,
                location,
                custom_note,
                return_at,
                updated_via_voice,
            } => {
                if let (Some(room_code), Some(uid)) = (&current_room, &current_user_id) {
                    {
                        let mut rooms = state.rooms.write().await;
                        if let Some(room) = rooms.get_mut(room_code) {
                            let presence = UserPresence {
                                user_id: uid.clone(),
                                display_name: current_display_name.clone(),
                                status,
                                location: location.trim().to_string(),
                                custom_note: custom_note.trim().to_string(),
                                return_at,
                                last_seen: Utc::now(),
                                updated_via_voice,
                            };
                            room.data.peers.insert(uid.clone(), presence.clone());
                            room.broadcast_packet(&ServerPacket::PresenceChanged { presence });
                        }
                    }
                    state.persist().await;
                }
            }

            ClientPacket::CreateSchedule {
                title,
                note,
                scheduled_for,
            } => {
                if let (Some(room_code), Some(uid)) = (&current_room, &current_user_id) {
                    let sched = SyncedSchedule {
                        id: Uuid::new_v4().to_string(),
                        title: if title.trim().is_empty() {
                            "Synced Hangout".to_string()
                        } else {
                            title.trim().to_string()
                        },
                        note: note.trim().to_string(),
                        scheduled_for,
                        created_by: uid.clone(),
                        created_by_name: current_display_name.clone(),
                        status: ScheduleStatus::Pending,
                        created_at: Utc::now(),
                    };
                    {
                        let mut rooms = state.rooms.write().await;
                        if let Some(room) = rooms.get_mut(room_code) {
                            room.data.schedules.push(sched.clone());
                            room.broadcast_packet(&ServerPacket::ScheduleUpserted {
                                schedule: sched,
                            });
                        }
                    }
                    state.persist().await;
                }
            }

            ClientPacket::RespondSchedule {
                schedule_id,
                status,
                snooze_minutes,
            } => {
                if let Some(room_code) = &current_room {
                    {
                        let mut rooms = state.rooms.write().await;
                        if let Some(room) = rooms.get_mut(room_code) {
                            if let Some(sched) =
                                room.data.schedules.iter_mut().find(|s| s.id == schedule_id)
                            {
                                sched.status = status.clone();
                                if let Some(mins) = snooze_minutes {
                                    sched.scheduled_for =
                                        sched.scheduled_for + Duration::minutes(mins.max(1));
                                }
                                let updated = sched.clone();
                                room.broadcast_packet(&ServerPacket::ScheduleUpserted {
                                    schedule: updated,
                                });
                            }
                        }
                    }
                    state.persist().await;
                }
            }

            ClientPacket::CancelSchedule { schedule_id } => {
                if let Some(room_code) = &current_room {
                    {
                        let mut rooms = state.rooms.write().await;
                        if let Some(room) = rooms.get_mut(room_code) {
                            room.data.schedules.retain(|s| s.id != schedule_id);
                            room.broadcast_packet(&ServerPacket::ScheduleRemoved { schedule_id });
                        }
                    }
                    state.persist().await;
                }
            }

            ClientPacket::Nudge { reason } => {
                if let (Some(room_code), Some(uid)) = (&current_room, &current_user_id) {
                    let rooms = state.rooms.read().await;
                    if let Some(room) = rooms.get(room_code) {
                        room.broadcast_packet(&ServerPacket::NudgeReceived {
                            from_user_id: uid.clone(),
                            from_name: current_display_name.clone(),
                            reason: reason.trim().to_string(),
                            timestamp: Utc::now(),
                        });
                    }
                }
            }

            ClientPacket::Heartbeat => {
                if let (Some(room_code), Some(uid)) = (&current_room, &current_user_id) {
                    let mut rooms = state.rooms.write().await;
                    if let Some(room) = rooms.get_mut(room_code) {
                        if let Some(peer) = room.data.peers.get_mut(uid) {
                            peer.last_seen = Utc::now();
                        }
                    }
                }
            }
        }
    }

    if let Some(handle) = broadcast_task {
        handle.abort();
    }
    writer_task.abort();

    // Mark peer Offline when their last connection closes
    if let (Some(room_code), Some(uid)) = (current_room, current_user_id) {
        let mut should_persist = false;
        {
            let mut rooms = state.rooms.write().await;
            if let Some(room) = rooms.get_mut(&room_code) {
                let remaining = room
                    .active_connections
                    .entry(uid.clone())
                    .and_modify(|c| *c = c.saturating_sub(1))
                    .or_insert(0);

                if *remaining == 0 {
                    room.active_connections.remove(&uid);
                    if let Some(peer) = room.data.peers.get_mut(&uid) {
                        peer.status = PresenceStatus::Offline;
                        peer.last_seen = Utc::now();
                        let updated = peer.clone();
                        room.broadcast_packet(&ServerPacket::PresenceChanged { presence: updated });
                        should_persist = true;
                    }
                }
            }
        }
        if should_persist {
            state.persist().await;
        }
    }
}


#[derive(Deserialize)]
struct VerifyTokenRequest {
    token: String,
}

#[derive(Serialize)]
struct VerifyTokenResponse {
    valid: bool,
    status: String,
    message: String,
}

async fn verify_cf_token_handler(
    Json(req): Json<VerifyTokenRequest>,
) -> Json<VerifyTokenResponse> {
    let token = req.token.trim();
    if token.is_empty() {
        return Json(VerifyTokenResponse {
            valid: false,
            status: "empty".to_string(),
            message: "Token is empty".to_string(),
        });
    }

    let client = reqwest::Client::new();
    match client
        .get("https://api.cloudflare.com/client/v4/user/tokens/verify")
        .bearer_auth(token)
        .send()
        .await
    {
        Ok(resp) => {
            if let Ok(json) = resp.json::<serde_json::Value>().await {
                let success = json.get("success").and_then(|v| v.as_bool()).unwrap_or(false);
                let status = json
                    .pointer("/result/status")
                    .and_then(|v| v.as_str())
                    .unwrap_or(if success { "active" } else { "invalid" })
                    .to_string();
                let msg = json
                    .pointer("/messages/0/message")
                    .or_else(|| json.pointer("/errors/0/message"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(if success { "Token is active and valid" } else { "Invalid Cloudflare API token" })
                    .to_string();
                Json(VerifyTokenResponse {
                    valid: success,
                    status,
                    message: msg,
                })
            } else {
                Json(VerifyTokenResponse {
                    valid: false,
                    status: "error".to_string(),
                    message: "Unexpected response from Cloudflare API".to_string(),
                })
            }
        }
        Err(err) => Json(VerifyTokenResponse {
            valid: false,
            status: "network_error".to_string(),
            message: format!("Could not reach Cloudflare API: {err}"),
        }),
    }
}
