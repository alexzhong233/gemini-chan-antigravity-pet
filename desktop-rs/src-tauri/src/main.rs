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
use tauri::menu::{
    CheckMenuItemBuilder, IsMenuItem, MenuBuilder, MenuItemBuilder, MenuItemKind,
    PredefinedMenuItem, SubmenuBuilder,
};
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
const RING_WIDTH: f64 = 340.0;
const RING_HEIGHT: f64 = 424.0;
const RING_RADIUS: f64 = 26.0;
const DEFAULT_VISIBILITY_SHORTCUT: &str = "CommandOrControl+Shift+G";
const OVERLAY_KINDS: [&str; 4] = ["character", "quota", "context", "cache"];
const RING_KINDS: [&str; 3] = ["quota", "context", "cache"];

#[derive(Clone)]
struct ReadyInfo {
    port: u16,
    scale: f64,
    always_on_top: bool,
    show_dock_icon: bool,
    side: String,
    character_position: Option<(f64, f64)>,
    visibility_shortcut: String,
}

#[derive(Clone)]
struct ControlState {
    show_quota: bool,
    show_context: bool,
    show_cache: bool,
    overlay_hidden: bool,
    edge_inset: f64,
    show_pet: bool,
    show_quota_ring: bool,
    show_context_ring: bool,
    show_cache_ring: bool,
    quota_position: Option<(f64, f64)>,
    context_position: Option<(f64, f64)>,
    cache_position: Option<(f64, f64)>,
}

impl Default for ControlState {
    fn default() -> Self {
        Self {
            show_quota: false,
            show_context: false,
            show_cache: false,
            overlay_hidden: false,
            edge_inset: 0.0,
            show_pet: true,
            show_quota_ring: true,
            show_context_ring: true,
            show_cache_ring: true,
            quota_position: None,
            context_position: None,
            cache_position: None,
        }
    }
}

#[derive(Clone, Copy)]
struct RingPlacement {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    scale: f64,
    center_x: f64,
    center_y: f64,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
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
    kind: String,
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
    hit_regions: Mutex<HashMap<String, Vec<HitRegion>>>,
    ignoring_cursor: Mutex<HashMap<String, bool>>,
    feather_active: AtomicBool,
    system_paused: AtomicBool,
    control: Mutex<ControlState>,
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
            hit_regions: Mutex::new(HashMap::new()),
            ignoring_cursor: Mutex::new(HashMap::new()),
            feather_active: AtomicBool::new(false),
            system_paused: AtomicBool::new(false),
            control: Mutex::new(ControlState::default()),
        }
    }

    #[cfg_attr(target_os = "macos", allow(dead_code))]
    fn show_dock_icon(&self) -> bool {
        self.ready
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|info| info.show_dock_icon))
            .unwrap_or(false)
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

    fn ready_details(&self) -> (f64, String, Option<(f64, f64)>) {
        if let Ok(guard) = self.ready.lock() {
            if let Some(info) = guard.as_ref() {
                return (info.scale, info.side.clone(), info.character_position);
            }
        }
        (1.0, "left".to_string(), None)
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
                                visibility_shortcut: message
                                    .get("visibilityShortcut")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|value| !value.is_empty())
                                    .unwrap_or(DEFAULT_VISIBILITY_SHORTCUT)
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
                                "quota" => "quota",
                                "context" => "context",
                                "cache" => "cache",
                                _ => "character",
                            };
                            if let Some(event) = message.get("event").and_then(Value::as_str) {
                                if reader_app.get_webview_window(target).is_some() {
                                    let payload = message.get("payload").cloned().unwrap_or(Value::Null);
                                    let scoped = format!("{target}:{event}");
                                    let _ = reader_app.emit_to(target, &scoped, payload);
                                }
                            }
                        }
                        "window" => {
                            if let Some(action) = message.get("action").and_then(Value::as_str) {
                                handle_window_action(&reader_app, &reader_shared, action);
                            }
                        }
                        "control" => {
                            handle_control(&reader_app, &reader_shared, &message);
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

fn window_logical_geometry(window: &WebviewWindow) -> Option<(f64, f64, f64, f64, f64)> {
    let monitor_scale = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor.scale_factor())
        .filter(|scale| scale.is_finite() && *scale > 0.0);
    let raw_scale = window.scale_factor().ok().unwrap_or(1.0);
    let scale = monitor_scale.unwrap_or(if raw_scale.is_finite() && raw_scale > 0.0 {
        raw_scale
    } else {
        1.0
    });
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    Some((
        position.x as f64 / scale,
        position.y as f64 / scale,
        size.width as f64 / scale,
        size.height as f64 / scale,
        scale,
    ))
}

fn character_geometry(app: &AppHandle, shared: &Shared) -> (f64, f64, f64, f64) {
    if let Some(window) = app.get_webview_window("character") {
        if let Some((x, y, width, height, _scale)) = window_logical_geometry(&window) {
            return (x, y, width, height);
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

fn clamp_f(value: f64, min: f64, max: f64) -> f64 {
    value.max(min).min(max)
}

fn place_ring_window(
    target: (f64, f64),
    work_area: (f64, f64, f64, f64),
    preferred_scale: f64,
    edge_inset: f64,
) -> RingPlacement {
    let (wx, wy, ww, wh) = work_area;
    let preferred = if preferred_scale.is_finite() && preferred_scale > 0.0 {
        preferred_scale
    } else {
        1.0
    };
    let raw_scale = preferred
        .min(ww / RING_WIDTH)
        .min(wh / RING_HEIGHT);
    let scale = if raw_scale.is_finite() && raw_scale > 0.0 {
        raw_scale
    } else {
        1.0
    };
    let width = (RING_WIDTH * scale).round();
    let height = (RING_HEIGHT * scale).round();
    let pad = ((RING_RADIUS + 10.0) * scale).ceil();
    let inset = (edge_inset * scale)
        .round()
        .min((ww / 2.0).floor() - pad);
    let min_cx = wx + pad + inset;
    let max_cx = wx + ww - pad - inset;
    let cx = clamp_f(target.0, min_cx, max_cx);
    let min_cy = wy + pad;
    let max_cy = wy + wh - pad;
    let cy = clamp_f(target.1, min_cy, max_cy);
    let x = clamp_f((cx - width / 2.0).round(), wx, wx + ww - width);
    let y = clamp_f((cy - height / 2.0).round(), wy, wy + wh - height);
    RingPlacement {
        x,
        y,
        width,
        height,
        scale,
        center_x: cx,
        center_y: cy,
    }
}

fn docked_ring_point(
    kind: &str,
    app: &AppHandle,
    shared: &Arc<Shared>,
    control: &ControlState,
) -> (f64, f64) {
    let (cx, cy, _cw, _ch) = character_geometry(app, shared);
    let (scale, side) = shared.ready_values();
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let slot = match kind {
        "context" => if control.show_quota_ring { 1.0 } else { 0.0 },
        "cache" => {
            (if control.show_quota_ring { 1.0 } else { 0.0 })
                + (if control.show_context_ring { 1.0 } else { 0.0 })
        }
        _ => 0.0,
    };
    let mut center = 291.0 - slot * 60.0;
    if !control.show_pet {
        center -= 14.0;
    }
    let x = (cx + if side == "left" { center } else { 640.0 - center } * scale).round();
    let y = (cy + 266.0 * scale).round();
    (x, y)
}

struct RingSpec {
    target: (f64, f64),
    work_area: (f64, f64, f64, f64),
    placement: RingPlacement,
}

fn build_ring_spec(
    app: &AppHandle,
    shared: &Arc<Shared>,
    control: &ControlState,
    kind: &str,
    preferred_scale: f64,
) -> RingSpec {
    let saved = match kind {
        "quota" => control.quota_position,
        "context" => control.context_position,
        "cache" => control.cache_position,
        _ => None,
    };
    let target = saved.unwrap_or_else(|| docked_ring_point(kind, app, shared, control));
    let work_area = monitor_work_area_for_point(app, target.0, target.1);
    let placement = place_ring_window(target, work_area, preferred_scale, control.edge_inset);
    RingSpec {
        target,
        work_area,
        placement,
    }
}

fn point_distance(a: (f64, f64), b: (f64, f64)) -> f64 {
    let dx = a.0 - b.0;
    let dy = a.1 - b.1;
    (dx * dx + dy * dy).sqrt()
}

fn adjust_ring_pair(
    quota: &mut RingSpec,
    context: &mut RingSpec,
    preferred_scale: f64,
    edge_inset: f64,
) {
    if quota.work_area != context.work_area {
        return;
    }
    let spacing = (RING_RADIUS * (quota.placement.scale + context.placement.scale)
        + 6.0 * quota.placement.scale.min(context.placement.scale))
    .ceil();
    let q_center = (quota.placement.center_x, quota.placement.center_y);
    let c_center = (context.placement.center_x, context.placement.center_y);
    if point_distance(q_center, c_center) >= spacing {
        return;
    }
    let q_clamped = point_distance(q_center, quota.target) > 0.0;
    let c_clamped = point_distance(c_center, context.target) > 0.0;
    let index = if c_clamped {
        1
    } else if q_clamped {
        0
    } else {
        return;
    };
    let anchor = if index == 0 { c_center } else { q_center };
    let original = if index == 0 { q_center } else { c_center };
    let work_area = if index == 0 {
        quota.work_area
    } else {
        context.work_area
    };
    let candidates = [
        (anchor.0, anchor.1 - spacing),
        (anchor.0, anchor.1 + spacing),
        (anchor.0 - spacing, anchor.1),
        (anchor.0 + spacing, anchor.1),
    ];
    let mut options: Vec<RingPlacement> = candidates
        .iter()
        .map(|point| place_ring_window(*point, work_area, preferred_scale, edge_inset))
        .filter(|placement| {
            point_distance((placement.center_x, placement.center_y), anchor) >= spacing
        })
        .collect();
    options.sort_by(|a, b| {
        let da = point_distance((a.center_x, a.center_y), original);
        let db = point_distance((b.center_x, b.center_y), original);
        da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
    });
    if let Some(best) = options.first().copied() {
        if index == 0 {
            quota.placement = best;
        } else {
            context.placement = best;
        }
    }
}

fn notify_ring_geometry(shared: &Arc<Shared>, kind: &str, placement: RingPlacement) {
    let scale = if placement.scale.is_finite() && placement.scale > 0.0 {
        placement.scale
    } else {
        1.0
    };
    shared.send_line(json!({
        "type": "send",
        "channel": "window:geometry",
        "payload": {
            "kind": kind,
            "x": placement.x,
            "y": placement.y,
            "width": placement.width,
            "height": placement.height,
            "scale": placement.scale,
            "ring": {
                "x": (placement.center_x - placement.x) / scale,
                "y": (placement.center_y - placement.y) / scale
            }
        }
    }));
}

fn create_ring_window(
    app: &AppHandle,
    shared: &Arc<Shared>,
    kind: &str,
    placement: &RingPlacement,
) -> Result<WebviewWindow, String> {
    let base = shared
        .base_url()
        .ok_or_else(|| "Worker base URL is not ready".to_string())?;
    let url = format!("{base}/desktop/index.html?kind={kind}")
        .parse::<tauri::Url>()
        .map_err(|error| error.to_string())?;
    let builder = WebviewWindowBuilder::new(app, kind, WebviewUrl::External(url))
        .title("Gemini-chan")
        .inner_size(placement.width, placement.height)
        .position(placement.x, placement.y)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .always_on_top(shared.always_on_top.load(Ordering::SeqCst))
        .focused(false)
        .focusable(false)
        .visible(true)
        .visible_on_all_workspaces(true)
        .initialization_script(shared.bridge_script.clone());
    #[cfg(not(target_os = "macos"))]
    let builder = builder.skip_taskbar(!shared.show_dock_icon());
    #[cfg(target_os = "macos")]
    let builder = builder.skip_taskbar(true);
    let window = builder.build().map_err(|error| error.to_string())?;
    let _ = window.set_zoom(placement.scale);
    let menu_shared = shared.clone();
    window.on_menu_event(move |_window, event| {
        let id = event.id().as_ref().to_string();
        handle_menu_id(&menu_shared, &id);
    });
    Ok(window)
}

fn sync_overlay_windows(app: &AppHandle, shared: &Arc<Shared>) {
    let control = shared
        .control
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    let (scale, _side) = shared.ready_values();
    let preferred_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let quota_effective = control.show_quota && !control.overlay_hidden;
    let context_effective = control.show_context && !control.overlay_hidden;
    let cache_effective = control.show_cache && !control.overlay_hidden;
    let mut quota_spec = if quota_effective {
        Some(build_ring_spec(app, shared, &control, "quota", preferred_scale))
    } else {
        None
    };
    let mut context_spec = if context_effective {
        Some(build_ring_spec(app, shared, &control, "context", preferred_scale))
    } else {
        None
    };
    let cache_spec = if cache_effective {
        Some(build_ring_spec(app, shared, &control, "cache", preferred_scale))
    } else {
        None
    };
    if let (Some(quota), Some(context)) = (quota_spec.as_mut(), context_spec.as_mut()) {
        adjust_ring_pair(quota, context, preferred_scale, control.edge_inset);
    }
    let drag_kind = shared
        .drag
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|drag| drag.kind.clone()));
    for kind in RING_KINDS {
        let config_visible = match kind {
            "quota" => control.show_quota,
            "context" => control.show_context,
            "cache" => control.show_cache,
            _ => false,
        };
        if !config_visible {
            if let Some(window) = app.get_webview_window(kind) {
                let _ = window.destroy();
            }
            if let Ok(mut map) = shared.hit_regions.lock() {
                map.remove(kind);
            }
            if let Ok(mut map) = shared.ignoring_cursor.lock() {
                map.remove(kind);
            }
            continue;
        }
        if control.overlay_hidden {
            if let Some(window) = app.get_webview_window(kind) {
                let _ = window.hide();
            }
            continue;
        }
        let spec = match kind {
            "quota" => quota_spec.as_ref(),
            "context" => context_spec.as_ref(),
            "cache" => cache_spec.as_ref(),
            _ => None,
        };
        let Some(spec) = spec else {
            continue;
        };
        let placement = spec.placement;
        let dragging = drag_kind.as_deref() == Some(kind);
        if let Some(window) = app.get_webview_window(kind) {
            if !dragging {
                let _ = window.set_size(LogicalSize::new(placement.width, placement.height));
                let _ = window.set_position(LogicalPosition::new(placement.x, placement.y));
                let _ = window.set_zoom(placement.scale);
            }
            if !window.is_visible().unwrap_or(false) {
                let _ = window.show();
            }
            if !dragging {
                notify_ring_geometry(shared, kind, placement);
            }
        } else {
            match create_ring_window(app, shared, kind, &placement) {
                Ok(window) => {
                    let _ = window.show();
                    notify_ring_geometry(shared, kind, placement);
                }
                Err(error) => eprintln!("Could not create {kind} overlay window: {error}"),
            }
        }
    }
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
        WindowEvent::Destroyed if event_shared.hub_open.swap(false, Ordering::SeqCst) => {
            event_shared.send_line(json!({
                "type": "send",
                "channel": "window:closed",
                "payload": { "target": "hub" }
            }));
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
        WindowEvent::Destroyed if event_shared.stack_open.swap(false, Ordering::SeqCst) => {
            event_shared.send_line(json!({
                "type": "send",
                "channel": "window:closed",
                "payload": { "target": "stack" }
            }));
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

fn start_drag(app: &AppHandle, shared: &Shared, payload: Option<Value>, kind: &str) {
    let Some(cursor) = valid_point(&payload) else {
        return;
    };
    let Some(window) = app.get_webview_window(kind) else {
        return;
    };
    let start_position = window_logical_geometry(&window)
        .map(|(x, y, _width, _height, _scale)| (x, y))
        .unwrap_or((0.0, 0.0));
    if let Ok(mut drag) = shared.drag.lock() {
        *drag = Some(DragState {
            kind: kind.to_string(),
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
            if let Some(window) = app.get_webview_window(&drag.kind) {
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
    let mut moved_kind: Option<String> = None;
    if let Ok(mut guard) = shared.drag.lock() {
        if let Some(drag) = guard.as_mut() {
            moved = apply_move_locked(app, drag, point);
            if moved {
                moved_kind = Some(drag.kind.clone());
            }
            *guard = None;
        }
    }
    if moved {
        if let Some(kind) = moved_kind {
            if let Some(window) = app.get_webview_window(&kind) {
                if let Some((logical_x, logical_y, width, height, _raw_scale)) =
                    window_logical_geometry(&window)
                {
                    if kind == "character" {
                        let (ready_scale, side) = shared.ready_values();
                        let scale = if ready_scale.is_finite() && ready_scale > 0.0 {
                            ready_scale
                        } else {
                            1.0
                        };
                        let (offset_x, offset_y) = stage_anchor_offset(scale, &side);
                        let anchor_x = logical_x + offset_x;
                        let anchor_y = logical_y + offset_y;
                        if let Ok(mut guard) = shared.ready.lock() {
                            if let Some(info) = guard.as_mut() {
                                info.character_position =
                                    Some((anchor_x.round(), anchor_y.round()));
                            }
                        }
                        shared.send_line(json!({
                            "type": "send",
                            "channel": "pet:save-position",
                            "payload": {
                                "kind": "character",
                                "x": anchor_x.round(),
                                "y": anchor_y.round()
                            }
                        }));
                    } else {
                        let center_x = logical_x + width / 2.0;
                        let center_y = logical_y + height / 2.0;
                        shared.send_line(json!({
                            "type": "send",
                            "channel": "pet:save-position",
                            "payload": {
                                "kind": kind,
                                "x": center_x.round(),
                                "y": center_y.round()
                            }
                        }));
                    }
                }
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

fn invoke_worker(
    shared: &Arc<Shared>,
    channel: &str,
    payload: Option<Value>,
) -> Result<Value, String> {
    let id = shared.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = mpsc::channel::<Result<Value, String>>();
    shared
        .pending
        .lock()
        .map_err(|_| "Worker invoke lock poisoned".to_string())?
        .insert(id, tx);
    shared.send_line(json!({
        "type": "invoke",
        "id": id,
        "channel": channel,
        "payload": payload.unwrap_or(Value::Null)
    }));
    match rx.recv_timeout(Duration::from_secs(5)) {
        Ok(result) => result,
        Err(RecvTimeoutError::Timeout) => {
            if let Ok(mut pending) = shared.pending.lock() {
                pending.remove(&id);
            }
            Err(format!("Worker invoke timed out: {channel}"))
        }
        Err(RecvTimeoutError::Disconnected) => Err("Worker reply channel closed".to_string()),
    }
}

fn fetch_menu_template(
    shared: &Arc<Shared>,
    payload: Option<Value>,
) -> Result<Vec<Value>, String> {
    let result = invoke_worker(shared, "menu:template", payload)?;
    result
        .as_array()
        .cloned()
        .ok_or_else(|| "Invalid menu template from state worker".to_string())
}

fn build_menu_item(
    app: &AppHandle,
    item: &Value,
) -> tauri::Result<Option<MenuItemKind<tauri::Wry>>> {
    let kind = item
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("normal");
    if kind == "separator" {
        return Ok(Some(MenuItemKind::Predefined(
            PredefinedMenuItem::separator(app)?,
        )));
    }
    let label = item.get("label").and_then(Value::as_str).unwrap_or("");
    let id = item.get("id").and_then(Value::as_str).unwrap_or(label);
    let enabled = item
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let checked = item
        .get("checked")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if kind == "submenu" {
        let mut children = Vec::new();
        if let Some(items) = item.get("items").and_then(Value::as_array) {
            for child in items {
                if let Some(menu_item) = build_menu_item(app, child)? {
                    children.push(menu_item);
                }
            }
        }
        let refs: Vec<&dyn IsMenuItem<tauri::Wry>> = children
            .iter()
            .map(|child| child as &dyn IsMenuItem<tauri::Wry>)
            .collect();
        let submenu = SubmenuBuilder::with_id(app, id, label)
            .enabled(enabled)
            .items(&refs)
            .build()?;
        return Ok(Some(MenuItemKind::Submenu(submenu)));
    }
    if kind == "checkbox" {
        let check = CheckMenuItemBuilder::with_id(id, label)
            .checked(checked)
            .enabled(enabled)
            .build(app)?;
        return Ok(Some(MenuItemKind::Check(check)));
    }
    let menu_item = MenuItemBuilder::with_id(id, label)
        .enabled(enabled)
        .build(app)?;
    Ok(Some(MenuItemKind::MenuItem(menu_item)))
}

fn build_menu_from_template(
    app: &AppHandle,
    template: &[Value],
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let mut items = Vec::new();
    for item in template {
        if let Some(menu_item) = build_menu_item(app, item)? {
            items.push(menu_item);
        }
    }
    let refs: Vec<&dyn IsMenuItem<tauri::Wry>> = items
        .iter()
        .map(|item| item as &dyn IsMenuItem<tauri::Wry>)
        .collect();
    MenuBuilder::new(app).items(&refs).build()
}

fn refresh_tray_menu(app: &AppHandle, shared: &Arc<Shared>) {
    let Ok(template) = fetch_menu_template(shared, None) else {
        return;
    };
    let Ok(menu) = build_menu_from_template(app, &template) else {
        return;
    };
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_menu(Some(menu));
    }
}

fn apply_character_geometry(app: &AppHandle, shared: &Shared) {
    let (scale, side, position) = shared.ready_details();
    let scale = if scale.is_finite() && scale > 0.0 {
        scale.clamp(0.4, 2.0)
    } else {
        1.0
    };
    let (wx, wy, ww, wh) = match position {
        Some((ax, ay)) => monitor_work_area_for_point(app, ax, ay),
        None => work_area_logical(app),
    };
    let width = (CHARACTER_BASE_WIDTH * scale).round().max(120.0).min(ww * 0.9);
    let height = (CHARACTER_BASE_HEIGHT * scale).round().max(140.0).min(wh * 0.9);
    let (x, y) = match position {
        Some((ax, ay)) => {
            let (ox, oy) = stage_anchor_offset(scale, &side);
            let min_x = wx - (ox - 120.0 * scale);
            let max_x = (wx + ww - (ox + 120.0 * scale)).max(min_x);
            let min_y = wy - 24.0 * scale;
            let max_y = (wy + wh - height + 10.0 * scale).max(min_y);
            (
                (ax - ox).clamp(min_x, max_x),
                (ay - oy).clamp(min_y, max_y),
            )
        }
        None => (wx + ww - width - 18.0, wy + wh - height - 18.0),
    };
    if let Some(window) = app.get_webview_window("character") {
        let _ = window.set_size(LogicalSize::new(width, height));
        let _ = window.set_position(LogicalPosition::new(x, y));
    }
    if let Some(window) = app.get_webview_window("hub") {
        let (hx, hy) = hub_window_position(app, shared);
        let _ = window.set_position(LogicalPosition::new(hx, hy));
    }
    if let Some(window) = app.get_webview_window("stack") {
        let height = shared
            .stack_height
            .lock()
            .map(|value| *value)
            .unwrap_or(112.0);
        let (sx, sy) = stack_window_position(app, shared, height);
        let _ = window.set_position(LogicalPosition::new(sx, sy));
    }
}

fn parse_optional_point(value: Option<&Value>) -> Option<(f64, f64)> {
    let value = value?;
    if value.is_null() {
        return None;
    }
    let x = value.get("x")?.as_f64()?;
    let y = value.get("y")?.as_f64()?;
    if x.is_finite() && y.is_finite() && x.abs() <= 1_000_000.0 && y.abs() <= 1_000_000.0 {
        Some((x, y))
    } else {
        None
    }
}

fn apply_control(app: &AppHandle, shared: &Arc<Shared>, message: &Value) {
    let always_on_top = message.get("alwaysOnTop").and_then(Value::as_bool);
    if let Some(value) = always_on_top {
        shared.always_on_top.store(value, Ordering::SeqCst);
        for label in ["character", "quota", "context", "hub", "stack"] {
            if let Some(window) = app.get_webview_window(label) {
                let _ = window.set_always_on_top(value);
            }
        }
    }
    let scale = message
        .get("scale")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0);
    let side = message
        .get("side")
        .and_then(Value::as_str)
        .filter(|value| *value == "left" || *value == "right")
        .map(str::to_string);
    let show_dock_icon = message.get("showDockIcon").and_then(Value::as_bool);
    let overlay_hidden = message.get("overlayHidden").and_then(Value::as_bool);
    let feather_active = message.get("featherActive").and_then(Value::as_bool);
    if let Some(value) = feather_active {
        shared.feather_active.store(value, Ordering::SeqCst);
    }
    if let Ok(mut control) = shared.control.lock() {
        if let Some(value) = overlay_hidden {
            control.overlay_hidden = value;
        }
        if let Some(value) = message.get("showQuota").and_then(Value::as_bool) {
            control.show_quota = value;
        }
        if let Some(value) = message.get("showContext").and_then(Value::as_bool) {
            control.show_context = value;
        }
        if let Some(value) = message.get("showCache").and_then(Value::as_bool) {
            control.show_cache = value;
        }
        if let Some(value) = message
            .get("edgeInset")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
        {
            control.edge_inset = value.max(0.0);
        }
        if let Some(value) = message.get("showPet").and_then(Value::as_bool) {
            control.show_pet = value;
        }
        if let Some(value) = message.get("showQuotaRing").and_then(Value::as_bool) {
            control.show_quota_ring = value;
        }
        if let Some(value) = message.get("showContextRing").and_then(Value::as_bool) {
            control.show_context_ring = value;
        }
        if let Some(value) = message.get("showCacheRing").and_then(Value::as_bool) {
            control.show_cache_ring = value;
        }
        if message.get("quotaPosition").is_some() {
            control.quota_position = parse_optional_point(message.get("quotaPosition"));
        }
        if message.get("contextPosition").is_some() {
            control.context_position = parse_optional_point(message.get("contextPosition"));
        }
        if message.get("cachePosition").is_some() {
            control.cache_position = parse_optional_point(message.get("cachePosition"));
        }
    }
    let (previous_scale, previous_side, previous_position) = shared.ready_details();
    let has_character_position = message.get("characterPosition").is_some();
    let character_position = parse_optional_point(message.get("characterPosition"));
    let position_changed = has_character_position && character_position != previous_position;
    let dragging_character = shared
        .drag
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|drag| drag.kind == "character"))
        .unwrap_or(false);
    let geometry_changed = scale
        .map(|value| (value - previous_scale).abs() > f64::EPSILON)
        .unwrap_or(false)
        || side
            .as_deref()
            .map(|value| value != previous_side)
            .unwrap_or(false)
        || (position_changed && !dragging_character);
    if scale.is_some()
        || side.is_some()
        || show_dock_icon.is_some()
        || always_on_top.is_some()
        || position_changed
    {
        if let Ok(mut guard) = shared.ready.lock() {
            if let Some(info) = guard.as_mut() {
                if let Some(value) = scale {
                    info.scale = value;
                }
                if let Some(value) = side {
                    info.side = value;
                }
                if let Some(value) = show_dock_icon {
                    info.show_dock_icon = value;
                }
                if let Some(value) = always_on_top {
                    info.always_on_top = value;
                }
                if position_changed {
                    info.character_position = character_position;
                }
            }
        }
    }
    if geometry_changed {
        apply_character_geometry(app, shared);
    }
    #[cfg(target_os = "macos")]
    if let Some(show) = show_dock_icon {
        let _ = app.set_activation_policy(if show {
            tauri::ActivationPolicy::Regular
        } else {
            tauri::ActivationPolicy::Accessory
        });
        let _ = app.set_dock_visibility(show);
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(show) = show_dock_icon {
        for label in OVERLAY_KINDS {
            if let Some(window) = app.get_webview_window(label) {
                let _ = window.set_skip_taskbar(!show);
            }
        }
    }
    if let Some(hidden) = overlay_hidden {
        if let Some(window) = app.get_webview_window("character") {
            if hidden {
                let _ = window.hide();
            } else {
                let _ = window.show();
            }
        }
    }
    sync_overlay_windows(app, shared);
    refresh_tray_menu(app, shared);
}

fn handle_control(app: &AppHandle, shared: &Arc<Shared>, message: &Value) {
    let app_clone = app.clone();
    let shared_clone = shared.clone();
    let payload = message.clone();
    let _ = app.run_on_main_thread(move || apply_control(&app_clone, &shared_clone, &payload));
}

fn handle_menu_id(shared: &Arc<Shared>, id: &str) {
    shared.send_line(json!({
        "type": "send",
        "channel": "menu:action",
        "payload": { "action": id }
    }));
}

fn tray_icon_image(app: &AppHandle) -> Option<Image<'static>> {
    let source = app.default_window_icon()?;
    let src_w = source.width() as usize;
    let src_h = source.height() as usize;
    if src_w == 0 || src_h == 0 {
        return None;
    }
    let target: usize = if cfg!(target_os = "macos") { 36 } else { 32 };
    if src_w <= target && src_h <= target {
        return Some(Image::new_owned(
            source.rgba().to_vec(),
            source.width(),
            source.height(),
        ));
    }
    let src = source.rgba();
    let mut dst = vec![0u8; target * target * 4];
    for ty in 0..target {
        let y0 = ty * src_h / target;
        let y1 = ((ty + 1) * src_h / target).max(y0 + 1).min(src_h);
        for tx in 0..target {
            let x0 = tx * src_w / target;
            let x1 = ((tx + 1) * src_w / target).max(x0 + 1).min(src_w);
            let mut r = 0u64;
            let mut g = 0u64;
            let mut b = 0u64;
            let mut a = 0u64;
            let mut count = 0u64;
            for sy in y0..y1 {
                for sx in x0..x1 {
                    let i = (sy * src_w + sx) * 4;
                    let alpha = src[i + 3] as u64;
                    r += src[i] as u64 * alpha;
                    g += src[i + 1] as u64 * alpha;
                    b += src[i + 2] as u64 * alpha;
                    a += alpha;
                    count += 1;
                }
            }
            let out = (ty * target + tx) * 4;
            let avg_a = (a + count / 2) / count;
            dst[out + 3] = avg_a.min(255) as u8;
            dst[out] = (r + a / 2).checked_div(a).unwrap_or(0).min(255) as u8;
            dst[out + 1] = (g + a / 2).checked_div(a).unwrap_or(0).min(255) as u8;
            dst[out + 2] = (b + a / 2).checked_div(a).unwrap_or(0).min(255) as u8;
        }
    }
    Some(Image::new_owned(dst, target as u32, target as u32))
}

fn setup_tray(app: &AppHandle, shared: &Arc<Shared>) -> Result<(), Box<dyn std::error::Error>> {
    let template = fetch_menu_template(shared, None)?;
    let menu = build_menu_from_template(app, &template)?;
    let tray_shared = shared.clone();
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("Gemini-chan")
        .menu(&menu)
        .on_menu_event(move |_app, event| {
            let id = event.id().as_ref().to_string();
            handle_menu_id(&tray_shared, &id);
        });
    if let Some(icon) = tray_icon_image(app) {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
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
    let builder = WebviewWindowBuilder::new(app, "character", WebviewUrl::External(url))
        .title("Gemini-chan")
        .inner_size(width, height)
        .position(x, y)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(ready.always_on_top)
        .resizable(false)
        .focused(false)
        .visible(true)
        .visible_on_all_workspaces(true)
        .initialization_script(shared.bridge_script.clone());
    #[cfg(not(target_os = "macos"))]
    let builder = builder.skip_taskbar(!ready.show_dock_icon);
    #[cfg(target_os = "macos")]
    let builder = builder.skip_taskbar(true);
    let window = builder.build()?;
    Ok(window)
}

#[cfg(target_os = "macos")]
mod platform_lock {
    use std::ffi::CString;
    use std::os::raw::{c_char, c_void};

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGSessionCopyCurrentDictionary() -> *const c_void;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            c_str: *const c_char,
            encoding: u32,
        ) -> *const c_void;
        fn CFDictionaryGetValue(dictionary: *const c_void, key: *const c_void) -> *const c_void;
        fn CFBooleanGetValue(value: *const c_void) -> u8;
        fn CFGetTypeID(value: *const c_void) -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFRelease(value: *const c_void);
    }

    pub fn is_screen_locked() -> bool {
        const UTF8_ENCODING: u32 = 0x0800_0100;
        unsafe {
            let dictionary = CGSessionCopyCurrentDictionary();
            if dictionary.is_null() {
                return false;
            }
            let Ok(key_name) = CString::new("CGSSessionScreenIsLocked") else {
                CFRelease(dictionary);
                return false;
            };
            let key =
                CFStringCreateWithCString(std::ptr::null(), key_name.as_ptr(), UTF8_ENCODING);
            if key.is_null() {
                CFRelease(dictionary);
                return false;
            }
            let value = CFDictionaryGetValue(dictionary, key);
            let locked = !value.is_null()
                && CFGetTypeID(value) == CFBooleanGetTypeID()
                && CFBooleanGetValue(value) != 0;
            CFRelease(key);
            CFRelease(dictionary);
            locked
        }
    }
}

#[cfg(target_os = "windows")]
mod platform_lock {
    use std::os::raw::c_void;

    #[link(name = "user32")]
    extern "system" {
        fn OpenInputDesktop(dw_flags: u32, f_inherit: i32, dw_desired_access: u32) -> *mut c_void;
        fn CloseDesktop(desktop: *mut c_void) -> i32;
    }

    pub fn is_screen_locked() -> bool {
        const DESKTOP_SWITCHDESKTOP: u32 = 0x0100;
        unsafe {
            let desktop = OpenInputDesktop(0, 0, DESKTOP_SWITCHDESKTOP);
            if desktop.is_null() {
                true
            } else {
                CloseDesktop(desktop);
                false
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform_lock {
    pub fn is_screen_locked() -> bool {
        false
    }
}

fn spawn_lock_monitor(shared: Arc<Shared>) {
    std::thread::spawn(move || {
        let mut last = false;
        loop {
            if shared.shutting_down.load(Ordering::SeqCst) {
                break;
            }
            let paused = platform_lock::is_screen_locked();
            if paused != last {
                last = paused;
                shared.system_paused.store(paused, Ordering::SeqCst);
                shared.send_line(json!({
                    "type": "send",
                    "channel": "system:paused",
                    "payload": { "paused": paused }
                }));
            }
            for _ in 0..20 {
                if shared.shutting_down.load(Ordering::SeqCst) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    });
}

fn spawn_cursor_monitor(app: AppHandle, shared: Arc<Shared>) {
    std::thread::spawn(move || {
        while !shared.shutting_down.load(Ordering::SeqCst) {
            let paused = shared.system_paused.load(Ordering::SeqCst);
            let drag_kind = shared
                .drag
                .lock()
                .ok()
                .and_then(|guard| guard.as_ref().map(|drag| drag.kind.clone()));
            let feather_active = shared.feather_active.load(Ordering::SeqCst);
            let cursor_physical = if paused {
                None
            } else {
                app.cursor_position().ok()
            };
            let mut any_visible = false;
            let mut cursor_near = false;
            let mut feather_emitted = false;
            for kind in OVERLAY_KINDS {
                let Some(window) = app.get_webview_window(kind) else {
                    continue;
                };
                if !window.is_visible().unwrap_or(false) {
                    continue;
                }
                any_visible = true;
                if paused {
                    continue;
                }
                let Some((outer_x, outer_y, width, height, scale)) =
                    window_logical_geometry(&window)
                else {
                    continue;
                };
                let Some(cursor) = cursor_physical else {
                    continue;
                };
                #[cfg(target_os = "macos")]
                let cursor_scale = app
                    .primary_monitor()
                    .ok()
                    .flatten()
                    .map(|monitor| monitor.scale_factor())
                    .filter(|value| value.is_finite() && *value > 0.0)
                    .unwrap_or(scale);
                #[cfg(not(target_os = "macos"))]
                let cursor_scale = scale;
                let cursor_x = cursor.x / cursor_scale;
                let cursor_y = cursor.y / cursor_scale;
                if cursor_x >= outer_x - 64.0
                    && cursor_x <= outer_x + width + 64.0
                    && cursor_y >= outer_y - 64.0
                    && cursor_y <= outer_y + height + 64.0
                {
                    cursor_near = true;
                }
                let local_x = cursor_x - outer_x;
                let local_y = cursor_y - outer_y;
                let regions = shared
                    .hit_regions
                    .lock()
                    .ok()
                    .and_then(|guard| guard.get(kind).cloned())
                    .unwrap_or_default();
                let dragging_this = drag_kind.as_deref() == Some(kind);
                let should_ignore = if dragging_this || regions.is_empty() {
                    false
                } else {
                    !regions
                        .iter()
                        .any(|region| region.contains(local_x, local_y))
                };
                let changed = {
                    let mut guard = shared
                        .ignoring_cursor
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let previous = *guard.get(kind).unwrap_or(&false);
                    guard.insert(kind.to_string(), should_ignore);
                    previous != should_ignore
                };
                if changed {
                    let _ = window.set_ignore_cursor_events(should_ignore);
                }
                if feather_active && kind == "character" && !feather_emitted {
                    let _ = app.emit_to(
                        "character",
                        "character:pet:cursor",
                        json!({ "x": local_x, "y": local_y }),
                    );
                    feather_emitted = true;
                }
            }
            let interval = if paused || !any_visible {
                500
            } else if drag_kind.is_some() || feather_active || cursor_near {
                24
            } else {
                180
            };
            std::thread::sleep(Duration::from_millis(interval));
        }
    });
}

fn setup_app(app: &mut tauri::App, shared: Arc<Shared>) -> Result<(), Box<dyn std::error::Error>> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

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
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        }
    }

    let character = create_character_window(&handle, &shared, &ready)?;
    let menu_shared = shared.clone();
    character.on_menu_event(move |_window, event| {
        let id = event.id().as_ref().to_string();
        handle_menu_id(&menu_shared, &id);
    });

    spawn_cursor_monitor(handle.clone(), shared.clone());
    spawn_lock_monitor(shared.clone());

    let shortcut = if ready.visibility_shortcut.trim().is_empty() {
        DEFAULT_VISIBILITY_SHORTCUT.to_string()
    } else {
        ready.visibility_shortcut.clone()
    };
    let shortcut_shared = shared.clone();
    if let Err(error) = handle.global_shortcut().on_shortcut(
        shortcut.as_str(),
        move |_app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                handle_menu_id(&shortcut_shared, "toggle-visibility");
            }
        },
    ) {
        eprintln!("Warning: could not register global shortcut {shortcut}: {error}");
    }

    setup_tray(&handle, &shared)?;
    Ok(())
}

fn payload_with_kind(payload: Option<Value>, kind: &str) -> Option<Value> {
    match payload {
        Some(Value::Object(mut map)) => {
            map.insert("kind".to_string(), Value::String(kind.to_string()));
            Some(Value::Object(map))
        }
        Some(Value::Null) | None => Some(json!({ "kind": kind })),
        Some(value) => Some(value),
    }
}

#[tauri::command]
async fn ipc_invoke(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, Arc<Shared>>,
    channel: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let shared = state.inner().clone();
    let kind = window.label().to_string();
    if channel == "pet:drag-end" {
        let moved = finish_drag(&app, &shared, payload);
        shared.send_line(json!({
            "type": "send",
            "channel": "pet:drag-end",
            "payload": { "kind": kind, "moved": moved }
        }));
        return Ok(Value::Bool(moved));
    }
    let payload = if channel.starts_with("pet:") {
        payload_with_kind(payload, &kind)
    } else {
        payload
    };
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
    window: tauri::WebviewWindow,
    state: State<'_, Arc<Shared>>,
    channel: String,
    payload: Option<Value>,
) -> Result<(), String> {
    let shared = state.inner().clone();
    let kind = window.label().to_string();
    match channel.as_str() {
        "pet:drag-start" => {
            start_drag(&app, &shared, payload, &kind);
            shared.send_line(json!({
                "type": "send",
                "channel": "pet:drag-start",
                "payload": { "kind": kind }
            }));
        }
        "pet:drag-move" => {
            move_drag(&app, &shared, payload);
            shared.send_line(json!({
                "type": "send",
                "channel": "pet:drag-move",
                "payload": { "kind": kind }
            }));
        }
        "pet:drag-cancel" => {
            if let Ok(mut guard) = shared.drag.lock() {
                *guard = None;
            }
            shared.send_line(json!({
                "type": "send",
                "channel": "pet:drag-cancel",
                "payload": { "kind": kind }
            }));
        }
        "stack:resize" => {
            resize_stack(&app, &shared, payload);
            shared.send_line(json!({
                "type": "send",
                "channel": "stack:resize",
                "payload": { "kind": kind }
            }));
        }
        "pet:hit-regions" => {
            let regions = parse_hit_regions(payload.as_ref());
            if let Ok(mut guard) = shared.hit_regions.lock() {
                guard.insert(kind.clone(), regions.clone());
            }
            shared.send_line(json!({
                "type": "send",
                "channel": "pet:hit-regions",
                "payload": { "kind": kind, "regions": regions }
            }));
        }
        "hub:focus" => {
            if let Some(window) = app.get_webview_window("hub") {
                let _ = window.set_focus();
            }
        }
        "pet:menu" => {
            if let Some(target) = app.get_webview_window(&kind) {
                let _ = target.show();
                let menu_payload = payload_with_kind(payload, &kind);
                match fetch_menu_template(&shared, menu_payload) {
                    Ok(template) => match build_menu_from_template(&app, &template) {
                        Ok(menu) => {
                            let _ = target.popup_menu(&menu);
                        }
                        Err(error) => eprintln!("Could not build desktop menu: {error}"),
                    },
                    Err(error) => eprintln!("Could not load desktop menu template: {error}"),
                }
            }
        }
        _ => {
            let payload = if channel.starts_with("pet:") {
                payload_with_kind(payload, &kind)
            } else {
                payload
            };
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
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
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
