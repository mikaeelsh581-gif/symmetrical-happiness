use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PresenceStatus {
    Online,
    Idle,
    Afk,
    Busy,
    Out,
    Offline,
}

impl Default for PresenceStatus {
    fn default() -> Self {
        Self::Offline
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserPresence {
    pub user_id: String,
    pub display_name: String,
    pub status: PresenceStatus,
    pub location: String,
    pub custom_note: String,
    pub return_at: Option<DateTime<Utc>>,
    pub last_seen: DateTime<Utc>,
    pub updated_via_voice: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub id: String,
    pub sender_id: String,
    pub sender_name: String,
    pub body: String,
    pub timestamp: DateTime<Utc>,
    pub read_by: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleStatus {
    Pending,
    Accepted,
    Declined,
    Snoozed,
    Completed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncedSchedule {
    pub id: String,
    pub title: String,
    pub note: String,
    pub scheduled_for: DateTime<Utc>,
    pub created_by: String,
    pub created_by_name: String,
    pub status: ScheduleStatus,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientPacket {
    Join {
        room_code: String,
        user_id: String,
        display_name: String,
    },
    SendMessage {
        body: String,
    },
    MarkRead {
        message_ids: Vec<String>,
    },
    Typing {
        is_typing: bool,
    },
    UpdatePresence {
        status: PresenceStatus,
        location: String,
        custom_note: String,
        return_at: Option<DateTime<Utc>>,
        updated_via_voice: bool,
    },
    CreateSchedule {
        title: String,
        note: String,
        scheduled_for: DateTime<Utc>,
    },
    RespondSchedule {
        schedule_id: String,
        status: ScheduleStatus,
        snooze_minutes: Option<i64>,
    },
    CancelSchedule {
        schedule_id: String,
    },
    Nudge {
        reason: String,
    },
    Heartbeat,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerPacket {
    RoomSnapshot {
        room_code: String,
        peers: Vec<UserPresence>,
        messages: Vec<ChatMessage>,
        schedules: Vec<SyncedSchedule>,
    },
    PresenceChanged {
        presence: UserPresence,
    },
    MessageReceived {
        message: ChatMessage,
    },
    MessagesRead {
        reader_id: String,
        message_ids: Vec<String>,
    },
    PeerTyping {
        user_id: String,
        display_name: String,
        is_typing: bool,
    },
    ScheduleUpserted {
        schedule: SyncedSchedule,
    },
    ScheduleRemoved {
        schedule_id: String,
    },
    NudgeReceived {
        from_user_id: String,
        from_name: String,
        reason: String,
        timestamp: DateTime<Utc>,
    },
    Error {
        message: String,
    },
}
