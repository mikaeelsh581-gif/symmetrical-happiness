mod parser;
mod protocol;
mod ws_client;

use std::sync::Arc;

use chrono::{DateTime, Utc};
use parser::{parse_voice_transcript, ParsedVoiceStatus};
use protocol::{ClientPacket, PresenceStatus, ScheduleStatus};
use serde::Serialize;
use tauri::{AppHandle, State};
use ws_client::{ConnectionConfig, WsClientState};

#[tauri::command]
async fn connect_server(
    app: AppHandle,
    state: State<'_, Arc<WsClientState>>,
    ws_url: String,
    room_code: String,
    user_id: String,
    display_name: String,
) -> Result<(), String> {
    let cfg = ConnectionConfig {
        ws_url,
        room_code,
        user_id,
        display_name,
    };
    state.inner().connect(app, cfg).await
}

#[tauri::command]
async fn send_chat(state: State<'_, Arc<WsClientState>>, body: String) -> Result<(), String> {
    state
        .inner()
        .send_packet(&ClientPacket::SendMessage { body })
        .await
}

#[tauri::command]
async fn set_typing(state: State<'_, Arc<WsClientState>>, is_typing: bool) -> Result<(), String> {
    state
        .inner()
        .send_packet(&ClientPacket::Typing { is_typing })
        .await
}

#[tauri::command]
async fn mark_read(
    state: State<'_, Arc<WsClientState>>,
    message_ids: Vec<String>,
) -> Result<(), String> {
    state
        .inner()
        .send_packet(&ClientPacket::MarkRead { message_ids })
        .await
}

#[tauri::command]
async fn update_presence(
    state: State<'_, Arc<WsClientState>>,
    status: PresenceStatus,
    location: String,
    custom_note: String,
    return_at: Option<DateTime<Utc>>,
    updated_via_voice: bool,
) -> Result<(), String> {
    state
        .inner()
        .send_packet(&ClientPacket::UpdatePresence {
            status,
            location,
            custom_note,
            return_at,
            updated_via_voice,
        })
        .await
}

#[tauri::command]
async fn parse_and_publish_voice_status(
    state: State<'_, Arc<WsClientState>>,
    transcript: String,
) -> Result<ParsedVoiceStatus, String> {
    let parsed = parse_voice_transcript(&transcript, Utc::now());
    state
        .inner()
        .send_packet(&ClientPacket::UpdatePresence {
            status: parsed.status.clone(),
            location: parsed.location.clone(),
            custom_note: parsed.custom_note.clone(),
            return_at: parsed.return_at,
            updated_via_voice: true,
        })
        .await?;
    Ok(parsed)
}

#[tauri::command]
async fn create_schedule(
    state: State<'_, Arc<WsClientState>>,
    title: String,
    note: String,
    scheduled_for: DateTime<Utc>,
) -> Result<(), String> {
    state
        .inner()
        .send_packet(&ClientPacket::CreateSchedule {
            title,
            note,
            scheduled_for,
        })
        .await
}

#[tauri::command]
async fn respond_schedule(
    state: State<'_, Arc<WsClientState>>,
    schedule_id: String,
    status: ScheduleStatus,
    snooze_minutes: Option<i64>,
) -> Result<(), String> {
    state
        .inner()
        .send_packet(&ClientPacket::RespondSchedule {
            schedule_id,
            status,
            snooze_minutes,
        })
        .await
}

#[tauri::command]
async fn cancel_schedule(
    state: State<'_, Arc<WsClientState>>,
    schedule_id: String,
) -> Result<(), String> {
    state
        .inner()
        .send_packet(&ClientPacket::CancelSchedule { schedule_id })
        .await
}

#[tauri::command]
async fn send_nudge(state: State<'_, Arc<WsClientState>>, reason: String) -> Result<(), String> {
    state
        .inner()
        .send_packet(&ClientPacket::Nudge { reason })
        .await
}


#[derive(Serialize)]
struct CloudflareVerifyResult {
    valid: bool,
    status: String,
    message: String,
}

#[tauri::command]
async fn verify_cloudflare_token(token: String) -> Result<CloudflareVerifyResult, String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Ok(CloudflareVerifyResult {
            valid: false,
            status: "empty".to_string(),
            message: "Token is empty".to_string(),
        });
    }

    let client = reqwest::Client::new();
    let resp = client
        .get("https://api.cloudflare.com/client/v4/user/tokens/verify")
        .bearer_auth(trimmed)
        .send()
        .await
        .map_err(|e| format!("Network error contacting Cloudflare: {e}"))?;

    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse Cloudflare response: {e}"))?;

    let success = json.get("success").and_then(|v| v.as_bool()).unwrap_or(false);
    let status = json
        .pointer("/result/status")
        .and_then(|v| v.as_str())
        .unwrap_or(if success { "active" } else { "invalid" })
        .to_string();
    let message = json
        .pointer("/messages/0/message")
        .or_else(|| json.pointer("/errors/0/message"))
        .and_then(|v| v.as_str())
        .unwrap_or(if success {
            "Token is active and valid"
        } else {
            "Invalid Cloudflare API token"
        })
        .to_string();

    Ok(CloudflareVerifyResult {
        valid: success,
        status,
        message,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let ws_state = Arc::new(WsClientState::new());

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(ws_state)
        .invoke_handler(tauri::generate_handler![
            connect_server,
            send_chat,
            set_typing,
            mark_read,
            update_presence,
            parse_and_publish_voice_status,
            create_schedule,
            respond_schedule,
            cancel_schedule,
            send_nudge,
            verify_cloudflare_token
        ])
        .run(tauri::generate_context!())
        .expect("error while running Vesper");
}
