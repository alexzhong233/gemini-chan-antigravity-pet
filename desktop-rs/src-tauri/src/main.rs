// @author zhongzhaorui
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::image::Image;
use tauri::menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

const CHARACTER_BASE_WIDTH: f64 = 640.0;
const CHARACTER_BASE_HEIGHT: f64 = 320.0;
const HUB_WIDTH: f64 = 320.0;
const HUB_HEIGHT: f64 = 336.0;
const STACK_WIDTH: f64 = 312.0;

#[derive(Clone)]
struct ReadyInfo {
    port: u16,
    scale: f64,
    always_on_top: bool,
    show_dock_icon: bool,
    side: String,
    character_position: Option<(f64, f64)>,
}

#[derive(Clone)]
struct HitRegion {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    circle: bool,
    corner_radius: f64,
}

impl HitRegion {
    fn contains(&self, px: f64, py: f64) -> bool {
        if self.width <= 0.0 || self.height <= 0.0 {
            return false;
        }
        let left = self.x;
        let top = self.y;
        let right = left + self.width;
        let bottom = top + self.height;
        if self.circle {
            let center_x = left + self.width / 2.0;
            let center_y = top + self.height / 2.0;
            let radius_x = self.width / 2.0;
            let radius_y = self.height / 2.0;
            let dx = (px - center_x) / radius_x;
            let dy = (py - center_y) / radius_y;
            return dx * dx + dy * dy <= 1.0;
        }
        if px < left || px > right || py < top || py > bottom {
            return false;
        }
        let radius = self
            .corner_radius
            .max(0.0)
            .min(self.width / 2.0)
            .min(self.height / 2.0);
        if radius <= 0.0 {
            return true;
        }
        let inset_left = left + radius;
        let inset_right = right - radius;
        let inset_top = top + radius;
        let inset_bottom = bottom - radius;
        let qx = if px < inset_left {
            inset_left - px
        } else if px > inset_right {
            px - inset_right
        } else {
            0.0
        };
        let qy = if py < inset_top {
            inset_top - py
        } else if py > inset_bottom {
            py - inset_bottom
        } else {
            0.0
        };
        qx * qx + qy * qy <= radius * radius
    }
}

struct WorkerHandle {
    child: Child,
    stdin: ChildStdin,
}

struct DragState {
    start_cursor: (f64, f64),
    start_position: (f64, f64),
    moving: bool,
}

struct Shared {
    worker: Mutex<Option<WorkerHandle>>,
    pending: Mutex<HashMap<u64, Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    base_url: Mutex<String>,
    ready: Mutex<Option<ReadyInfo>>,
    bridge_script: String,
    drag: Mutex<Option<DragState>>,
    hub_open: AtomicBool,
    stack_open: AtomicBool,
    hub_opened_at: Mutex<Option<Instant>>,
    stack_opened_at: Mutex<Option<Instant>>,
    stack_height: Mutex<f64>,
    always_on_top: AtomicBool,
    shutting_down: AtomicBool,
    hit_regions: Mutex<Vec<HitRegion>>,
    ignoring_cursor: AtomicBool,
}

impl Shared {
    fn new() -> Self {
        Self {
            worker: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(0),
            base_url: Mutex::new(String::new()),
            ready: Mutex::new(None),
            bridge_script: include_str!("../../bridge.js").to_string(),
            drag: Mutex::new(None),
            hub_open: AtomicBool::new(false),
            stack_open: AtomicBool::new(false),
            hub_opened_at: Mutex::new(None),
            stack_opened_at: Mutex::new(None),
            stack_height: Mutex::new(112.0),
            always_on_top: AtomicBool::new(true),
            shutting_down: AtomicBool::new(false),
            hit_regions: Mutex::new(Vec::new()),
            ignoring_cursor: AtomicBool::new(false),
        }
    }

    fn send_line(&self, message: Value) {
        let mut line = match serde_json::to_string(&message) {
            Ok(text) => text,
            Err(_) => return,
        };
        line.push('\n');
        if let Ok(mut guard) = self.worker.lock() {
            if let Some(worker) = guard.as_mut() {
                if worker.stdin.write_all(line.as_bytes()).is_err() {
                    return;
                }
                let _ = worker.stdin.flush();
            }
        }
    }

    fn kill_worker(&self) {
        if let Ok(mut guard) = self.worker.lock() {
            if let Some(mut worker) = guard.take() {
                let _ = worker.child.kill();
                let _ = worker.child.wait();
            }
        }
    }

    fn base_url(&self) -> Option<String> {
        let guard = self.base_url.lock().ok()?;
        if guard.is_empty() {
            None
        } else {
            Some(guard.clone())
        }
    }

    fn ready_values(&self) -> (f64, String) {
        if let Ok(guard) = self.ready.lock() {
            if let Some(info) = guard.as_ref() {
                return (info.scale, info.side.clone());
            }
        }
        (1.0, "left".to_string())
    }
}

fn resolve_repo_root() -> Option<PathBuf> {
    if let Ok(root) = std::env::var("GEMINI_CHAN_REPO_ROOT") {
        let candidate = PathBuf::from(root);
        if candidate.join("desktop-rs").join("state-worker.mjs").is_file() {
            return Some(candidate);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            if ancestor.join("desktop-rs").join("state-worker.mjs").is_file() {
                return Some(ancestor.to_path_buf());
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors() {
            if ancestor.join("desktop-rs").join("state-worker.mjs").is_file() {
                return Some(ancestor.to_path_buf());
            }
        }
    }
    None
}

fn resolve_node_bin() -> PathBuf {
    if let Ok(value) = std::env::var("GEMINI_CHAN_NODE_BIN") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(data_dir) = std::env::var("GEMINI_CHAN_DATA_DIR") {
        let path_file = PathBuf::from(data_dir).join("node-path");
        if let Ok(text) = std::fs::read_to_string(&path_file) {
            let trimmed = text.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                return PathBuf::from(trimmed);
            }
        }
    }
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        let path_file = PathBuf::from(home)
            .join(".antigravity-gemini-chan")
            .join("node-path");
        if let Ok(text) = std::fs::read_to_string(&path_file) {
            let trimmed = text.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                return PathBuf::from(trimmed);
            }
        }
    }
    PathBuf::from("node")
}

fn spawn_worker(shared: &Arc<Shared>, app: AppHandle) -> Result<ReadyInfo, String> {
    let repo_root = resolve_repo_root()
        .ok_or_else(|| "Could not locate repository root containing desktop-rs/state-worker.mjs".to_string())?;
    let node = resolve_node_bin();
    let worker_path = repo_root.join("desktop-rs").join("state-worker.mjs");
    let mut command = Command::new(&node);
    command
        .arg(&worker_path)
        .current_dir(&repo_root)
        .env("GEMINI_CHAN_RS_PID", std::process::id().to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not spawn state worker with {:?}: {error}", node))?;
    let stdin = child.stdin.take().ok_or_else(|| "Worker stdin unavailable".to_string())?;
    let stdout = child.stdout.take().ok_or_else(|| "Worker stdout unavailable".to_string())?;
    if let Ok(mut guard) = shared.worker.lock() {
        *guard = Some(WorkerHandle { child, stdin });
    }

    let (ready_tx, ready_rx) = mpsc::channel::<Result<ReadyInfo, String>>();
    let reader_shared = shared.clone();
    let reader_app = app.clone();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let mut ready_tx = Some(ready_tx);
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => {
                    if let Some(tx) = ready_tx.take() {
                        let _ = tx.send(Err("State worker exited before ready".to_string()));
                    }
                    if !reader_shared.shutting_down.load(Ordering::SeqCst) {
                        reader_app.exit(1);
                    }
                    break;
                }
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let message: Value = match serde_json::from_str(trimmed) {
                        Ok(value) => value,
                        Err(_) => continue,
                    };
                    match message.get("type").and_then(Value::as_str).unwrap_or("") {
                        "ready" => {
                            let info = ReadyInfo {
                                port: message.get("port").and_then(Value::as_u64).unwrap_or(0) as u16,
                                scale: message.get("scale").and_then(Value::as_f64).unwrap_or(1.0),
                                always_on_top: message
                                    .get("alwaysOnTop")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(true),
                                show_dock_icon: message
                                    .get("showDockIcon")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false),
                                side: message
                                    .get("side")
                                    .and_then(Value::as_str)
                                    .unwrap_or("left")
                                    .to_string(),
                                character_position: message
                                    .get("characterPosition")
                                    .and_then(|value| {
                                        let x = value.get("x")?.as_f64()?;
                                        let y = value.get("y")?.as_f64()?;
                                        if x.is_finite() && y.is_finite() {
                                            Some((x, y))
                                        } else {
                                            None
                                        }
                                    }),
                            };
                            if let Ok(mut base) = reader_shared.base_url.lock() {
                                *base = format!("http://127.0.0.1:{}", info.port);
                            }
                            if let Ok(mut slot) = reader_shared.ready.lock() {
                                *slot = Some(info.clone());
                            }
                            reader_shared
                                .always_on_top
                                .store(info.always_on_top, Ordering::SeqCst);
                            if let Some(tx) = ready_tx.take() {
                                let _ = tx.send(Ok(info));
                            }
                        }
                        "reply" => {
                            let id = message.get("id").and_then(Value::as_u64).unwrap_or(0);
                            let result = message.get("result").cloned().unwrap_or(Value::Null);
                            let error = message.get("error").cloned().unwrap_or(Value::Null);
                            if let Ok(mut pending) = reader_shared.pending.lock() {
                                if let Some(tx) = pending.remove(&id) {
                                    if error.is_null() {
                                        let _ = tx.send(Ok(result));
                                    } else {
                                        let text = error
                                            .as_str()
                                            .map(str::to_string)
                                            .unwrap_or_else(|| error.to_string());
                                        let _ = tx.send(Err(text));
                                    }
                                }
                            }
                        }
                        "emit" => {
                            let target = match message
                                .get("target")
                                .and_then(Value::as_str)
                                .unwrap_or("character")
                            {
                                "hub" => "hub",
                                "stack" => "stack",
                                _ => "character",
                            };
                            if let Some(event) = message.get("event").and_then(Value::as_str) {
                                let payload = message.get("payload").cloned().unwrap_or(Value::Null);
                                let _ = reader_app.emit_to(target, event, payload);
                            }
                        }
                        "window" => {
                            if let Some(action) = message.get("action").and_then(Value::as_str) {
                                handle_window_action(&reader_app, &reader_shared, action);
                            }
                        }
                        _ => {}
                    }
                }
                Err(_) => {
                    if let Some(tx) = ready_tx.take() {
                        let _ = tx.send(Err("State worker output failed".to_string()));
                    }
                    break;
                }
            }
        }
    });

    match ready_rx.recv_timeout(Duration::from_secs(10)) {
        Ok(Ok(info)) => Ok(info),
        Ok(Err(error)) => {
            shared.kill_worker();
            Err(error)
        }
        Err(_) => {
            shared.kill_worker();
            Err("Timed out waiting for state worker ready message".to_string())
        }
    }
}

fn work_area_logical(app: &AppHandle) -> (f64, f64, f64, f64) {
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        let scale = if scale > 0.0 { scale } else { 1.0 };
        let area = monitor.work_area();
        return (
            area.position.x as f64 / scale,
            area.position.y as f64 / scale,
            area.size.width as f64 / scale,
            area.size.height as f64 / scale,
        );
    }
    (0.0, 0.0, 1440.0, 900.0)
}

fn stage_anchor_offset(scale: f64, side: &str) -> (f64, f64) {
    let x = if side == "right" { 195.0 } else { 445.0 };
    (x * scale, 167.0 * scale)
}

fn monitor_work_area_for_point(app: &AppHandle, px: f64, py: f64) -> (f64, f64, f64, f64) {
    let Ok(monitors) = app.available_monitors() else {
        return work_area_logical(app);
    };
    let mut nearest: Option<((f64, f64, f64, f64), f64)> = None;
    for monitor in monitors {
        let scale = monitor.scale_factor();
        let scale = if scale > 0.0 { scale } else { 1.0 };
        let area = monitor.work_area();
        let wx = area.position.x as f64 / scale;
        let wy = area.position.y as f64 / scale;
        let ww = area.size.width as f64 / scale;
        let wh = area.size.height as f64 / scale;
        if px >= wx && px <= wx + ww && py >= wy && py <= wy + wh {
            return (wx, wy, ww, wh);
        }
        let dx = if px < wx {
            wx - px
        } else if px > wx + ww {
            px - (wx + ww)
        } else {
            0.0
        };
        let dy = if py < wy {
            wy - py
        } else if py > wy + wh {
            py - (wy + wh)
        } else {
            0.0
        };
        let distance = dx * dx + dy * dy;
        if nearest
            .as_ref()
            .map(|(_, best)| distance < *best)
            .unwrap_or(true)
        {
            nearest = Some(((wx, wy, ww, wh), distance));
        }
    }
    nearest
        .map(|(area, _)| area)
        .unwrap_or_else(|| work_area_logical(app))
}

fn character_geometry(app: &AppHandle, shared: &Shared) -> (f64, f64, f64, f64) {
    if let Some(window) = app.get_webview_window("character") {
        if let (Ok(position), Ok(size), Ok(scale)) = (
            window.outer_position(),
            window.inner_size(),
            window.scale_factor(),
        ) {
            let scale = if scale > 0.0 { scale } else { 1.0 };
            return (
                position.x as f64 / scale,
                position.y as f64 / scale,
                size.width as f64 / scale,
                size.height as f64 / scale,
            );
        }
    }
    let (wx, wy, ww, wh) = work_area_logical(app);
    let (_, _) = shared.ready_values();
    (
        wx + ww - CHARACTER_BASE_WIDTH - 18.0,
        wy + wh - CHARACTER_BASE_HEIGHT - 18.0,
        CHARACTER_BASE_WIDTH,
        CHARACTER_BASE_HEIGHT,
    )
}

fn hub_window_position(app: &AppHandle, shared: &Shared) -> (f64, f64) {
    let (cx, cy, _cw, ch) = character_geometry(app, shared);
    let (scale, side) = shared.ready_values();
    let (anchor_offset_x, anchor_offset_y) = stage_anchor_offset(scale, &side);
    let anchor_x = cx + anchor_offset_x;
    let anchor_y = cy + anchor_offset_y;
    let (wx, wy, ww, wh) = monitor_work_area_for_point(app, anchor_x, anchor_y);
    let pet_bottom = cy + ch;
    let side_gap = 125.0 * scale;
    let preferred_x = if side == "left" {
        anchor_x - side_gap - HUB_WIDTH
    } else {
        anchor_x + side_gap
    };
    let min_x = wx + 8.0;
    let max_x = (wx + ww - HUB_WIDTH - 8.0).max(min_x);
    let x = preferred_x.clamp(min_x, max_x);
    let preferred_y = pet_bottom - 16.0 * scale - HUB_HEIGHT;
    let min_y = wy + 8.0;
    let max_y = (wy + wh - HUB_HEIGHT - 8.0).max(min_y);
    let y = preferred_y.clamp(min_y, max_y);
    (x.round(), y.round())
}

fn stack_window_position(app: &AppHandle, shared: &Shared, height: f64) -> (f64, f64) {
    let (cx, cy, _cw, _ch) = character_geometry(app, shared);
    let (scale, side) = shared.ready_values();
    let (anchor_offset_x, anchor_offset_y) = stage_anchor_offset(scale, &side);
    let anchor_x = cx + anchor_offset_x;
    let anchor_y = cy + anchor_offset_y;
    let (wx, wy, ww, wh) = monitor_work_area_for_point(app, anchor_x, anchor_y);
    let min_x = wx + 8.0;
    let max_x = (wx + ww - STACK_WIDTH - 8.0).max(min_x);
    let x = (anchor_x - STACK_WIDTH / 2.0).clamp(min_x, max_x);
    let preferred_y = cy + 24.0 * scale - height;
    let min_y = wy + 6.0;
    let max_y = (wy + wh - height - 8.0).max(min_y);
    let y = preferred_y.clamp(min_y, max_y);
    (x.round(), y.round())
}

fn open_hub_window(app: &AppHandle, shared: &Arc<Shared>) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("hub") {
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let base = shared.base_url().ok_or_else(|| "Worker base URL is not ready".to_string())?;
    let url = format!("{base}/desktop/hub.html")
        .parse::<tauri::Url>()
        .map_err(|error| error.to_string())?;
    let (x, y) = hub_window_position(app, shared);
    let builder = WebviewWindowBuilder::new(app, "hub", WebviewUrl::External(url))
        .title("Gemini-chan Hub")
        .inner_size(HUB_WIDTH, HUB_HEIGHT)
        .position(x, y)
        .transparent(true)
        .decorations(false)
        .shadow(true)
        .resizable(false)
        .always_on_top(shared.always_on_top.load(Ordering::SeqCst))
        .skip_taskbar(true);
    #[cfg(target_os = "macos")]
    let builder = builder.accept_first_mouse(true);
    let window = builder
        .visible(true)
        .initialization_script(shared.bridge_script.clone())
        .build()
        .map_err(|error| error.to_string())?;
    shared.hub_open.store(true, Ordering::SeqCst);
    if let Ok(mut opened) = shared.hub_opened_at.lock() {
        *opened = Some(Instant::now());
    }
    let event_app = app.clone();
    let event_shared = shared.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(false) => {
            let should_close = event_shared
                .hub_opened_at
                .lock()
                .ok()
                .and_then(|guard| *guard)
                .map(|opened| opened.elapsed() >= Duration::from_millis(200))
                .unwrap_or(true);
            if should_close {
                if let Some(window) = event_app.get_webview_window("hub") {
                    let _ = window.destroy();
                }
            }
        }
        WindowEvent::Destroyed => {
            if event_shared.hub_open.swap(false, Ordering::SeqCst) {
                event_shared.send_line(json!({
                    "type": "send",
                    "channel": "window:closed",
                    "payload": { "target": "hub" }
                }));
            }
        }
        _ => {}
    });
    Ok(())
}

fn open_stack_window(app: &AppHandle, shared: &Arc<Shared>) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("stack") {
        let _ = window.show();
        return Ok(());
    }
    let base = shared.base_url().ok_or_else(|| "Worker base URL is not ready".to_string())?;
    let url = format!("{base}/desktop/stack.html")
        .parse::<tauri::Url>()
        .map_err(|error| error.to_string())?;
    let height = shared
        .stack_height
        .lock()
        .map(|value| *value)
        .unwrap_or(112.0);
    let (x, y) = stack_window_position(app, shared, height);
    let builder = WebviewWindowBuilder::new(app, "stack", WebviewUrl::External(url))
        .title("Live Conversations")
        .inner_size(STACK_WIDTH, height)
        .position(x, y)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .always_on_top(shared.always_on_top.load(Ordering::SeqCst))
        .skip_taskbar(true)
        .focusable(false)
        .focused(false);
    #[cfg(target_os = "macos")]
    let builder = builder.accept_first_mouse(true);
    let window = builder
        .visible(true)
        .initialization_script(shared.bridge_script.clone())
        .build()
        .map_err(|error| error.to_string())?;
    shared.stack_open.store(true, Ordering::SeqCst);
    if let Ok(mut opened) = shared.stack_opened_at.lock() {
        *opened = Some(Instant::now());
    }
    let event_app = app.clone();
    let event_shared = shared.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(false) => {
            let should_close = event_shared
                .stack_opened_at
                .lock()
                .ok()
                .and_then(|guard| *guard)
                .map(|opened| opened.elapsed() >= Duration::from_millis(100))
                .unwrap_or(true);
            if should_close {
                if let Some(window) = event_app.get_webview_window("stack") {
                    let _ = window.destroy();
                }
            }
        }
        WindowEvent::Destroyed => {
            if event_shared.stack_open.swap(false, Ordering::SeqCst) {
                event_shared.send_line(json!({
                    "type": "send",
                    "channel": "window:closed",
                    "payload": { "target": "stack" }
                }));
            }
        }
        _ => {}
    });
    Ok(())
}

fn handle_window_action(app: &AppHandle, shared: &Arc<Shared>, action: &str) {
    let action = action.to_string();
    let app_clone = app.clone();
    let shared_clone = shared.clone();
    let _ = app.run_on_main_thread(move || match action.as_str() {
        "open-hub" => {
            if let Err(error) = open_hub_window(&app_clone, &shared_clone) {
                eprintln!("Could not open hub window: {error}");
            }
        }
        "close-hub" => {
            if let Some(window) = app_clone.get_webview_window("hub") {
                let _ = window.destroy();
            } else {
                shared_clone.hub_open.store(false, Ordering::SeqCst);
            }
        }
        "open-stack" => {
            if let Err(error) = open_stack_window(&app_clone, &shared_clone) {
                eprintln!("Could not open stack window: {error}");
            }
        }
        "close-stack" => {
            if let Some(window) = app_clone.get_webview_window("stack") {
                let _ = window.destroy();
            } else {
                shared_clone.stack_open.store(false, Ordering::SeqCst);
            }
        }
        "quit" => {
            shared_clone.shutting_down.store(true, Ordering::SeqCst);
            app_clone.exit(0);
        }
        _ => {}
    });
}

fn valid_point(payload: &Option<Value>) -> Option<(f64, f64)> {
    let value = payload.as_ref()?;
    let x = value.get("x")?.as_f64()?;
    let y = value.get("y")?.as_f64()?;
    if x.is_finite() && y.is_finite() && x.abs() <= 1_000_000.0 && y.abs() <= 1_000_000.0 {
        Some((x, y))
    } else {
        None
    }
}

fn start_drag(app: &AppHandle, shared: &Shared, payload: Option<Value>) {
    let Some(cursor) = valid_point(&payload) else {
        return;
    };
    let Some(window) = app.get_webview_window("character") else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let start_position = window
        .outer_position()
        .map(|position| (position.x as f64 / scale, position.y as f64 / scale))
        .unwrap_or((0.0, 0.0));
    if let Ok(mut drag) = shared.drag.lock() {
        *drag = Some(DragState {
            start_cursor: cursor,
            start_position,
            moving: false,
        });
    }
}

fn apply_move_locked(app: &AppHandle, drag: &mut DragState, point: Option<(f64, f64)>) -> bool {
    if let Some((cursor_x, cursor_y)) = point {
        let dx = cursor_x - drag.start_cursor.0;
        let dy = cursor_y - drag.start_cursor.1;
        if !drag.moving && (dx * dx + dy * dy).sqrt() >= 5.0 {
            drag.moving = true;
        }
        if drag.moving {
            if let Some(window) = app.get_webview_window("character") {
                let _ = window.set_position(LogicalPosition::new(
                    drag.start_position.0 + dx,
                    drag.start_position.1 + dy,
                ));
            }
        }
    }
    drag.moving
}

fn move_drag(app: &AppHandle, shared: &Shared, payload: Option<Value>) {
    let point = valid_point(&payload);
    if let Ok(mut guard) = shared.drag.lock() {
        if let Some(drag) = guard.as_mut() {
            apply_move_locked(app, drag, point);
        }
    }
}

fn finish_drag(app: &AppHandle, shared: &Shared, payload: Option<Value>) -> bool {
    let point = valid_point(&payload);
    let mut moved = false;
    if let Ok(mut guard) = shared.drag.lock() {
        if let Some(drag) = guard.as_mut() {
            moved = apply_move_locked(app, drag, point);
            *guard = None;
        }
    }
    if moved {
        if let Some(window) = app.get_webview_window("character") {
            if let (Ok(position), Ok(raw_scale)) = (window.outer_position(), window.scale_factor()) {
                let raw_scale = if raw_scale > 0.0 { raw_scale } else { 1.0 };
                let (ready_scale, side) = shared.ready_values();
                let scale = if ready_scale.is_finite() && ready_scale > 0.0 {
                    ready_scale
                } else {
                    raw_scale
                };
                let (offset_x, offset_y) = stage_anchor_offset(scale, &side);
                let anchor_x = position.x as f64 / raw_scale + offset_x;
                let anchor_y = position.y as f64 / raw_scale + offset_y;
                shared.send_line(json!({
                    "type": "send",
                    "channel": "pet:save-position",
                    "payload": { "x": anchor_x.round(), "y": anchor_y.round() }
                }));
            }
        }
    }
    moved
}

fn parse_hit_regions(payload: Option<&Value>) -> Vec<HitRegion> {
    let Some(value) = payload else {
        return Vec::new();
    };
    let items = match value {
        Value::Array(items) => items.as_slice(),
        Value::Object(map) => map
            .get("regions")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]),
        _ => return Vec::new(),
    };
    let mut regions = Vec::new();
    for item in items {
        if regions.len() >= 24 {
            break;
        }
        let (Some(x), Some(y), Some(width), Some(height)) = (
            item.get("x").and_then(Value::as_f64),
            item.get("y").and_then(Value::as_f64),
            item.get("width").and_then(Value::as_f64),
            item.get("height").and_then(Value::as_f64),
        ) else {
            continue;
        };
        if !x.is_finite()
            || !y.is_finite()
            || !width.is_finite()
            || !height.is_finite()
            || width <= 0.0
            || height <= 0.0
        {
            continue;
        }
        let circle = item.get("circle").and_then(Value::as_bool).unwrap_or(false);
        let raw_corner = item
            .get("cornerRadius")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let corner_radius = if raw_corner.is_finite() && raw_corner > 0.0 {
            raw_corner
        } else {
            0.0
        };
        regions.push(HitRegion {
            x,
            y,
            width,
            height,
            circle,
            corner_radius,
        });
    }
    regions
}

fn resize_stack(app: &AppHandle, shared: &Shared, payload: Option<Value>) {
    let raw_height = match payload.as_ref() {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(112.0),
        Some(Value::String(text)) => text.parse::<f64>().unwrap_or(112.0),
        Some(Value::Object(map)) => map
            .get("height")
            .and_then(Value::as_f64)
            .unwrap_or(112.0),
        _ => 112.0,
    };
    let height = raw_height.round().clamp(56.0, 340.0);
    if let Ok(mut current) = shared.stack_height.lock() {
        *current = height;
    }
    if let Some(window) = app.get_webview_window("stack") {
        let _ = window.set_size(LogicalSize::new(STACK_WIDTH, height));
        let (x, y) = stack_window_position(app, shared, height);
        let _ = window.set_position(LogicalPosition::new(x, y));
    }
}

fn build_tray_menu(
    app: &AppHandle,
    always_on_top: bool,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let show_pet = MenuItemBuilder::with_id("show-pet", "Show/Hide Pet").build(app)?;
    let open_hub = MenuItemBuilder::with_id("open-hub", "Open Conversation Hub").build(app)?;
    let always_on_top_item = CheckMenuItemBuilder::with_id("always-on-top", "Always on Top")
        .checked(always_on_top)
        .build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Quit").build(app)?;
    MenuBuilder::new(app)
        .item(&show_pet)
        .item(&open_hub)
        .item(&always_on_top_item)
        .separator()
        .item(&quit)
        .build()
}

fn handle_menu_id(app: &AppHandle, shared: &Arc<Shared>, id: &str) {
    match id {
        "show-pet" => {
            if let Some(window) = app.get_webview_window("character") {
                let visible = window.is_visible().unwrap_or(true);
                if visible {
                    let _ = window.hide();
                } else {
                    let _ = window.show();
                }
                shared.send_line(json!({
                    "type": "send",
                    "channel": "menu:action",
                    "payload": { "action": "toggle-pet", "visible": !visible }
                }));
            }
        }
        "open-hub" => {
            shared.send_line(json!({
                "type": "send",
                "channel": "menu:action",
                "payload": { "action": "open-hub" }
            }));
        }
        "always-on-top" => {
            let next = !shared.always_on_top.load(Ordering::SeqCst);
            shared.always_on_top.store(next, Ordering::SeqCst);
            for label in ["character", "hub", "stack"] {
                if let Some(window) = app.get_webview_window(label) {
                    let _ = window.set_always_on_top(next);
                }
            }
            if let Some(tray) = app.tray_by_id("main") {
                if let Ok(menu) = build_tray_menu(app, next) {
                    let _ = tray.set_menu(Some(menu));
                }
            }
            shared.send_line(json!({
                "type": "send",
                "channel": "menu:action",
                "payload": { "action": "always-on-top", "value": next }
            }));
        }
        "quit" => {
            shared.shutting_down.store(true, Ordering::SeqCst);
            shared.kill_worker();
            app.exit(0);
        }
        _ => {}
    }
}

fn setup_tray(
    app: &AppHandle,
    shared: &Arc<Shared>,
    always_on_top: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let menu = build_tray_menu(app, always_on_top)?;
    let mut rgba = Vec::with_capacity(16 * 16 * 4);
    for y in 0..16 {
        for x in 0..16 {
            let dx = x as f64 - 7.5;
            let dy = y as f64 - 7.5;
            if dx * dx + dy * dy <= 45.0 {
                rgba.extend_from_slice(&[214, 155, 184, 255]);
            } else {
                rgba.extend_from_slice(&[0, 0, 0, 0]);
            }
        }
    }
    let icon = Image::new_owned(rgba, 16, 16);
    let tray_app = app.clone();
    let tray_shared = shared.clone();
    TrayIconBuilder::with_id("main")
        .icon(icon)
        .tooltip("Gemini-chan")
        .menu(&menu)
        .on_menu_event(move |_app, event| {
            let id = event.id().as_ref().to_string();
            handle_menu_id(&tray_app, &tray_shared, &id);
        })
        .build(app)?;
    Ok(())
}

fn create_character_window(
    app: &AppHandle,
    shared: &Arc<Shared>,
    ready: &ReadyInfo,
) -> Result<WebviewWindow, Box<dyn std::error::Error>> {
    let scale = if ready.scale.is_finite() && ready.scale > 0.0 {
        ready.scale.clamp(0.4, 2.0)
    } else {
        1.0
    };
    let (wx, wy, ww, wh) = match ready.character_position {
        Some((ax, ay)) => monitor_work_area_for_point(app, ax, ay),
        None => work_area_logical(app),
    };
    let width = (CHARACTER_BASE_WIDTH * scale).round().max(120.0).min(ww * 0.9);
    let height = (CHARACTER_BASE_HEIGHT * scale).round().max(140.0).min(wh * 0.9);
    let (x, y) = match ready.character_position {
        Some((ax, ay)) => {
            let (ox, oy) = stage_anchor_offset(scale, &ready.side);
            let min_x = wx - (ox - 120.0 * scale);
            let max_x = (wx + ww - (ox + 120.0 * scale)).max(min_x);
            let min_y = wy - 24.0 * scale;
            let max_y = (wy + wh - height + 10.0 * scale).max(min_y);
            ((ax - ox).clamp(min_x, max_x), (ay - oy).clamp(min_y, max_y))
        }
        None => (wx + ww - width - 18.0, wy + wh - height - 18.0),
    };
    let url = format!("http://127.0.0.1:{}/desktop/index.html", ready.port).parse::<tauri::Url>()?;
    let window = WebviewWindowBuilder::new(app, "character", WebviewUrl::External(url))
        .title("Gemini-chan")
        .inner_size(width, height)
        .position(x, y)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(ready.always_on_top)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible(true)
        .visible_on_all_workspaces(true)
        .initialization_script(shared.bridge_script.clone())
        .build()?;
    Ok(window)
}

fn setup_app(app: &mut tauri::App, shared: Arc<Shared>) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let ready = spawn_worker(&shared, handle.clone())?;

    if let Ok(mut slot) = shared.ready.lock() {
        *slot = Some(ready.clone());
    }
    if let Ok(mut base) = shared.base_url.lock() {
        *base = format!("http://127.0.0.1:{}", ready.port);
    }
    shared
        .always_on_top
        .store(ready.always_on_top, Ordering::SeqCst);

    #[cfg(target_os = "macos")]
    {
        if !ready.show_dock_icon {
            let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        }
    }

    let character = create_character_window(&handle, &shared, &ready)?;
    let menu_app = handle.clone();
    let menu_shared = shared.clone();
    character.on_menu_event(move |_window, event| {
        let id = event.id().as_ref().to_string();
        handle_menu_id(&menu_app, &menu_shared, &id);
    });

    let poll_app = handle.clone();
    let poll_shared = shared.clone();
    std::thread::spawn(move || loop {
        if poll_shared.shutting_down.load(Ordering::SeqCst) {
            break;
        }
        std::thread::sleep(Duration::from_millis(32));
        if poll_shared.shutting_down.load(Ordering::SeqCst) {
            break;
        }
        let Some(window) = poll_app.get_webview_window("character") else {
            continue;
        };
        let dragging = poll_shared
            .drag
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false);
        let regions = poll_shared
            .hit_regions
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        let should_ignore = if dragging || regions.is_empty() {
            false
        } else if let (Ok(cursor), Ok(outer), Ok(raw_scale)) = (
            poll_app.cursor_position(),
            window.outer_position(),
            window.scale_factor(),
        ) {
            let scale = if raw_scale > 0.0 { raw_scale } else { 1.0 };
            let local_x = (cursor.x - outer.x as f64) / scale;
            let local_y = (cursor.y - outer.y as f64) / scale;
            !regions
                .iter()
                .any(|region| region.contains(local_x, local_y))
        } else {
            false
        };
        if poll_shared
            .ignoring_cursor
            .swap(should_ignore, Ordering::SeqCst)
            != should_ignore
        {
            let _ = window.set_ignore_cursor_events(should_ignore);
        }
    });

    setup_tray(&handle, &shared, ready.always_on_top)?;
    Ok(())
}

#[tauri::command]
async fn ipc_invoke(
    app: AppHandle,
    state: State<'_, Arc<Shared>>,
    channel: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let shared = state.inner().clone();
    if channel == "pet:drag-end" {
        return Ok(Value::Bool(finish_drag(&app, &shared, payload)));
    }
    let id = shared.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = mpsc::channel::<Result<Value, String>>();
    shared
        .pending
        .lock()
        .map_err(|_| "IPC state lock poisoned".to_string())?
        .insert(id, tx);
    let message = json!({
        "type": "invoke",
        "id": id,
        "channel": channel,
        "payload": payload.unwrap_or(Value::Null)
    });
    shared.send_line(message);
    let wait = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(Duration::from_secs(60))
    })
    .await;
    match wait {
        Ok(Ok(Ok(value))) => Ok(value),
        Ok(Ok(Err(error))) => Err(error),
        Ok(Err(RecvTimeoutError::Timeout)) => {
            if let Ok(mut pending) = shared.pending.lock() {
                pending.remove(&id);
            }
            Err("Worker invoke timed out".to_string())
        }
        Ok(Err(RecvTimeoutError::Disconnected)) => {
            Err("Worker reply channel closed".to_string())
        }
        Err(error) => Err(format!("Worker invoke task failed: {error}")),
    }
}

#[tauri::command]
fn ipc_send(
    app: AppHandle,
    state: State<'_, Arc<Shared>>,
    channel: String,
    payload: Option<Value>,
) -> Result<(), String> {
    let shared = state.inner().clone();
    match channel.as_str() {
        "pet:drag-start" => start_drag(&app, &shared, payload),
        "pet:drag-move" => move_drag(&app, &shared, payload),
        "pet:drag-cancel" => {
            if let Ok(mut guard) = shared.drag.lock() {
                *guard = None;
            }
        }
        "stack:resize" => resize_stack(&app, &shared, payload),
        "pet:hit-regions" => {
            let regions = parse_hit_regions(payload.as_ref());
            if let Ok(mut guard) = shared.hit_regions.lock() {
                *guard = regions;
            }
        }
        "hub:focus" => {
            if let Some(window) = app.get_webview_window("hub") {
                let _ = window.set_focus();
            }
        }
        "pet:menu" => {
            if let Some(window) = app.get_webview_window("character") {
                let _ = window.show();
                if let Ok(menu) =
                    build_tray_menu(&app, shared.always_on_top.load(Ordering::SeqCst))
                {
                    let _ = window.popup_menu(&menu);
                }
            }
        }
        _ => {
            shared.send_line(json!({
                "type": "send",
                "channel": channel,
                "payload": payload.unwrap_or(Value::Null)
            }));
        }
    }
    Ok(())
}

fn main() {
    let shared = Arc::new(Shared::new());
    let setup_shared = shared.clone();
    let run_shared = shared.clone();

    let app = tauri::Builder::default()
        .manage(shared)
        .setup(move |app| setup_app(app, setup_shared))
        .invoke_handler(tauri::generate_handler![ipc_invoke, ipc_send])
        .build(tauri::generate_context!())
        .expect("error while building Gemini-chan Tauri application");

    app.run(move |_app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            run_shared.shutting_down.store(true, Ordering::SeqCst);
            run_shared.kill_worker();
        }
    });
}
