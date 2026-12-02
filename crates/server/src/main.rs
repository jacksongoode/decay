use axum::{
    extract::{
        ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade},
        State,
    },
    response::Response,
    routing::get,
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env,
    net::SocketAddr,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
};
use tokio::sync::mpsc;
use tower_http::services::ServeDir;

type Users = Arc<Mutex<HashMap<usize, mpsc::UnboundedSender<Utf8Bytes>>>>;

static NEXT_ID: AtomicUsize = AtomicUsize::new(1);

#[tokio::main(flavor = "current_thread")]
async fn main() {
    dotenvy::dotenv().ok();
    let var = |key: &str, default: &str| env::var(key).unwrap_or_else(|_| default.into());

    let addr: SocketAddr = format!("0.0.0.0:{}", var("PORT", "3443")).parse().unwrap();
    let tls = axum_server::tls_rustls::RustlsConfig::from_pem_file(
        var("CERT_PATH", "certs/cert.pem"),
        var("KEY_PATH", "certs/key.pem"),
    )
    .await
    .expect("failed to load the TLS certificate");

    let app = Router::new()
        .route("/ws", get(websocket))
        .route("/api/ice-servers", get(ice_servers))
        .fallback_service(ServeDir::new("www"))
        .with_state(Users::default());

    println!("Listening on https://{addr}");
    axum_server::bind_rustls(addr, tls)
        .serve(app.into_make_service())
        .await
        .unwrap();
}

async fn websocket(upgrade: WebSocketUpgrade, State(users): State<Users>) -> Response {
    // Signaling messages are small; axum's 128 KiB default buffers would dominate memory.
    upgrade
        .read_buffer_size(4096)
        .write_buffer_size(0)
        .on_upgrade(|socket| relay(socket, users))
}

/// Forwards each JSON message to the user named in its `to_id`, stamped with the sender's `from_id`.
async fn relay(mut socket: WebSocket, users: Users) {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, mut rx) = mpsc::unbounded_channel();

    let welcome = json!({ "type": "Welcome", "user_id": id }).to_string();
    tx.send(welcome.into()).ok();
    users.lock().unwrap().insert(id, tx);
    broadcast_users(&users);

    loop {
        tokio::select! {
            Some(text) = rx.recv() => {
                if socket.send(Message::Text(text)).await.is_err() {
                    break;
                }
            }
            message = socket.recv() => match message {
                Some(Ok(Message::Text(text))) => forward(id, &text, &users),
                Some(Ok(_)) => {}
                _ => break,
            },
        }
    }

    users.lock().unwrap().remove(&id);
    broadcast_users(&users);
}

fn forward(from: usize, text: &str, users: &Users) {
    let Ok(Value::Object(mut message)) = serde_json::from_str(text) else {
        return;
    };
    let Some(to) = message.get("to_id").and_then(Value::as_u64) else {
        return;
    };

    message.insert("from_id".into(), from.into());
    if let Some(peer) = users.lock().unwrap().get(&(to as usize)) {
        peer.send(Value::Object(message).to_string().into()).ok();
    }
}

fn broadcast_users(users: &Users) {
    let users = users.lock().unwrap();
    let list: Utf8Bytes = json!({ "type": "UserList", "users": users.keys().collect::<Vec<_>>() })
        .to_string()
        .into();
    for tx in users.values() {
        tx.send(list.clone()).ok();
    }
}

async fn ice_servers() -> Json<Value> {
    let mut servers = vec![json!({ "urls": "stun:stun.l.google.com:19302" })];

    if let (Ok(username), Ok(credential)) = (env::var("TURN_USERNAME"), env::var("TURN_CREDENTIAL"))
    {
        servers.push(json!({
            "urls": ["turn:global.relay.metered.ca:80", "turn:global.relay.metered.ca:443"],
            "username": username,
            "credential": credential,
        }));
    }

    Json(json!({ "iceServers": servers }))
}
