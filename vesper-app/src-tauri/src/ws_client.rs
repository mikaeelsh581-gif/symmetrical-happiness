use std::sync::Arc;

use futures_util::{SinkExt, StreamExt};
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::{connect_async, tungstenite::Message};

use crate::protocol::{ClientPacket, ServerPacket};

#[derive(Clone)]
pub struct ConnectionConfig {
    pub ws_url: String,
    pub room_code: String,
    pub user_id: String,
    pub display_name: String,
}

pub struct WsClientState {
    outbound: Mutex<Option<mpsc::UnboundedSender<String>>>,
    task_handle: Mutex<Option<tokio::task::JoinHandle<()>>>,
    current_user_id: Mutex<String>,
}

impl WsClientState {
    pub fn new() -> Self {
        Self {
            outbound: Mutex::new(None),
            task_handle: Mutex::new(None),
            current_user_id: Mutex::new(String::new()),
        }
    }

    pub async fn connect(self: &Arc<Self>, app: AppHandle, cfg: ConnectionConfig) -> Result<(), String> {
        {
            let mut handle = self.task_handle.lock().await;
            if let Some(h) = handle.take() {
                h.abort();
            }
        }
        {
            let mut uid = self.current_user_id.lock().await;
            *uid = cfg.user_id.clone();
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        {
            let mut out = self.outbound.lock().await;
            *out = Some(tx.clone());
        }

        let self_clone = Arc::clone(self);
        let handle = tokio::spawn(async move {
            loop {
                let _ = app.emit("vesper:connection", "connecting");
                match connect_async(&cfg.ws_url).await {
                    Ok((ws_stream, _)) => {
                        let _ = app.emit("vesper:connection", "connected");
                        let (mut write, mut read) = ws_stream.split();

                        let join = ClientPacket::Join {
                            room_code: cfg.room_code.clone(),
                            user_id: cfg.user_id.clone(),
                            display_name: cfg.display_name.clone(),
                        };
                        if let Ok(json) = serde_json::to_string(&join) {
                            let _ = write.send(Message::Text(json)).await;
                        }

                        let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(20));

                        loop {
                            tokio::select! {
                                Some(payload) = rx.recv() => {
                                    if write.send(Message::Text(payload)).await.is_err() {
                                        break;
                                    }
                                }
                                _ = heartbeat.tick() => {
                                    if let Ok(hb) = serde_json::to_string(&ClientPacket::Heartbeat) {
                                        if write.send(Message::Text(hb)).await.is_err() {
                                            break;
                                        }
                                    }
                                }
                                incoming = read.next() => {
                                    match incoming {
                                        Some(Ok(Message::Text(text))) => {
                                            if let Ok(pkt) = serde_json::from_str::<ServerPacket>(&text) {
                                                let my_id = self_clone.current_user_id.lock().await.clone();
                                                maybe_notify(&app, &pkt, &my_id);
                                                let _ = app.emit("vesper:packet", &pkt);
                                            }
                                        }
                                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                                            break;
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        }
                    }
                    Err(_) => {}
                }

                let _ = app.emit("vesper:connection", "reconnecting");
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            }
        });

        let mut slot = self.task_handle.lock().await;
        *slot = Some(handle);
        Ok(())
    }

    pub async fn send_packet(&self, packet: &ClientPacket) -> Result<(), String> {
        let json = serde_json::to_string(packet).map_err(|e| e.to_string())?;
        let guard = self.outbound.lock().await;
        if let Some(tx) = guard.as_ref() {
            tx.send(json).map_err(|e| e.to_string())
        } else {
            Err("Not connected to Vesper server".to_string())
        }
    }
}

fn maybe_notify(app: &AppHandle, packet: &ServerPacket, my_id: &str) {
    match packet {
        ServerPacket::ScheduleUpserted { schedule } if schedule.created_by != my_id => {
            let _ = app
                .notification()
                .builder()
                .title(format!("Synced Plan from {}", schedule.created_by_name))
                .body(format!("{} — check Vesper to respond", schedule.title))
                .show();
        }
        ServerPacket::NudgeReceived {
            from_user_id,
            from_name,
            reason,
            ..
        } if from_user_id != my_id => {
            let body = if reason.is_empty() {
                "Pinged you on Vesper".to_string()
            } else {
                reason.clone()
            };
            let _ = app
                .notification()
                .builder()
                .title(format!("Ping from {from_name}"))
                .body(body)
                .show();
        }
        ServerPacket::MessageReceived { message } if message.sender_id != my_id => {
            let _ = app
                .notification()
                .builder()
                .title(&message.sender_name)
                .body(&message.body)
                .show();
        }
        _ => {}
    }
}
