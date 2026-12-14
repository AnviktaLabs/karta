//! Win32 Core Audio WASAPI active playback interlock (§5.4).
//!
//! Enumerates active render audio endpoints via `IMMDeviceEnumerator` ->
//! `IAudioSessionManager2` -> `IAudioSessionControl2` + `IAudioMeterInformation::GetPeakValue()`
//! so Karta can verify in hardware whether Karta's browser (`msedge.exe`), host process
//! (`karta-native-host.exe`), or any monitored PID is actively playing audio before
//! accepting a push-to-talk voice approval.

use crate::capture::utc_timestamp_iso8601;
use serde::{Deserialize, Serialize};

pub const DEFAULT_PEAK_THRESHOLD: f32 = 0.0005;

pub const DEFAULT_MONITORED_PROCESSES: &[&str] = &[
    "msedge.exe",
    "chrome.exe",
    "karta-native-host.exe",
];

/// Matches `AudioSessionStateSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AudioSessionState {
    Inactive,
    Active,
    Expired,
}

/// Matches `ActiveAudioSessionSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveAudioSession {
    pub pid: u32,
    pub process_name: String,
    pub state: AudioSessionState,
    pub peak: f32,
}

/// Matches `AudioPlaybackStatusSchema` in `packages/shared/src/voice-types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioPlaybackStatus {
    pub karta_audio_playing: bool,
    pub active_audio_sessions: Vec<ActiveAudioSession>,
    pub checked_at: String,
    pub monitored_pids: Vec<u32>,
}

/// Pure decision function for §5.4 playback interlock so unit tests can verify every edge case.
pub fn evaluate_karta_audio_playing(
    sessions: &[ActiveAudioSession],
    monitored_pids: &[u32],
    monitored_process_names: &[String],
    peak_threshold: f32,
    internal_tts_playing: bool,
) -> bool {
    if internal_tts_playing {
        return true;
    }

    let threshold = peak_threshold.clamp(0.0, 1.0);
    for s in sessions {
        if s.state != AudioSessionState::Active {
            continue;
        }
        let pid_match = monitored_pids.contains(&s.pid);
        let proc_lower = s.process_name.to_ascii_lowercase();
        let name_match = monitored_process_names
            .iter()
            .any(|n| n.eq_ignore_ascii_case(&proc_lower));

        if (pid_match || name_match) && s.peak >= threshold {
            return true;
        }
    }

    false
}

/// Queries live Windows WASAPI render audio sessions and computes `kartaAudioPlaying`.
pub fn query_playback_status(
    monitored_pids: &[u32],
    monitored_process_names: Option<&[String]>,
    peak_threshold: Option<f32>,
) -> AudioPlaybackStatus {
    let names: Vec<String> = match monitored_process_names {
        Some(list) if !list.is_empty() => list.to_vec(),
        _ => DEFAULT_MONITORED_PROCESSES
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
    };
    let threshold = peak_threshold.unwrap_or(DEFAULT_PEAK_THRESHOLD);
    let internal_tts_playing = super::is_host_tts_playing();

    let mut sessions = enumerate_wasapi_active_sessions();

    // If our own host is actively rendering TTS via cpal, ensure it appears even on virtual devices.
    if internal_tts_playing {
        let own_pid = std::process::id();
        if !sessions.iter().any(|s| s.pid == own_pid) {
            sessions.push(ActiveAudioSession {
                pid: own_pid,
                process_name: "karta-native-host.exe".to_string(),
                state: AudioSessionState::Active,
                peak: 0.5,
            });
        }
    }

    let karta_audio_playing = evaluate_karta_audio_playing(
        &sessions,
        monitored_pids,
        &names,
        threshold,
        internal_tts_playing,
    );

    AudioPlaybackStatus {
        karta_audio_playing,
        active_audio_sessions: sessions,
        checked_at: utc_timestamp_iso8601(),
        monitored_pids: monitored_pids.to_vec(),
    }
}

#[cfg(windows)]
fn enumerate_wasapi_active_sessions() -> Vec<ActiveAudioSession> {
    use std::collections::HashMap;
    use windows::core::{Interface, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, RPC_E_CHANGED_MODE};
    use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, AudioSessionStateActive, AudioSessionStateExpired,
        AudioSessionStateInactive, IAudioSessionControl2, IAudioSessionManager2, IMMDevice,
        IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    fn resolve_process_name(pid: u32) -> String {
        if pid == 0 {
            return "System Sounds".to_string();
        }
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return format!("pid:{pid}");
            };
            let mut buf = [0u16; 1024];
            let mut size = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut size,
            );
            let _ = CloseHandle(handle);
            if ok.is_ok() && size > 0 {
                let full = String::from_utf16_lossy(&buf[..size as usize]);
                return full
                    .rsplit(['\\', '/'])
                    .next()
                    .unwrap_or(&full)
                    .to_string();
            }
        }
        format!("pid:{pid}")
    }

    unsafe fn collect_render_endpoints(enumerator: &IMMDeviceEnumerator) -> Vec<IMMDevice> {
        let mut endpoints = Vec::new();
        if let Ok(collection) = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) {
            let count = collection.GetCount().unwrap_or(0);
            for i in 0..count {
                if let Ok(dev) = collection.Item(i) {
                    endpoints.push(dev);
                }
            }
        }
        if endpoints.is_empty() {
            if let Ok(def) = enumerator.GetDefaultAudioEndpoint(eRender, eConsole) {
                endpoints.push(def);
            }
        }
        endpoints
    }

    unsafe fn collect_device_sessions(
        device: &IMMDevice,
        merged: &mut HashMap<u32, ActiveAudioSession>,
    ) {
        let Ok(mgr) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else {
            return;
        };
        let Ok(sess_enum) = mgr.GetSessionEnumerator() else {
            return;
        };
        let Ok(count) = sess_enum.GetCount() else {
            return;
        };

        for idx in 0..count {
            let Ok(ctrl) = sess_enum.GetSession(idx) else {
                continue;
            };
            let Ok(raw_state) = ctrl.GetState() else {
                continue;
            };
            let state = if raw_state == AudioSessionStateActive {
                AudioSessionState::Active
            } else if raw_state == AudioSessionStateInactive {
                AudioSessionState::Inactive
            } else if raw_state == AudioSessionStateExpired {
                AudioSessionState::Expired
            } else {
                AudioSessionState::Inactive
            };

            // Report active sessions (plus any session with measurable peak > 0).
            let peak = ctrl
                .cast::<IAudioMeterInformation>()
                .ok()
                .and_then(|meter| meter.GetPeakValue().ok())
                .unwrap_or(0.0)
                .clamp(0.0, 1.0);

            if state != AudioSessionState::Active && peak <= 0.0001 {
                continue;
            }

            let pid = ctrl
                .cast::<IAudioSessionControl2>()
                .ok()
                .and_then(|c2| c2.GetProcessId().ok())
                .unwrap_or(0);
            let process_name = resolve_process_name(pid);

            merged
                .entry(pid)
                .and_modify(|existing| {
                    if peak > existing.peak {
                        existing.peak = peak;
                    }
                    if state == AudioSessionState::Active {
                        existing.state = AudioSessionState::Active;
                    }
                })
                .or_insert(ActiveAudioSession {
                    pid,
                    process_name,
                    state,
                    peak,
                });
        }
    }

    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        let should_uninit = if hr.is_ok() {
            true
        } else if hr == RPC_E_CHANGED_MODE {
            false
        } else {
            return Vec::new();
        };
        let _com_guard = ComGuard(should_uninit);

        let Ok(enumerator): Result<IMMDeviceEnumerator, _> =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
        else {
            return Vec::new();
        };

        let endpoints = collect_render_endpoints(&enumerator);
        let mut merged: HashMap<u32, ActiveAudioSession> = HashMap::new();
        for device in &endpoints {
            collect_device_sessions(device, &mut merged);
        }

        let mut list: Vec<ActiveAudioSession> = merged.into_values().collect();
        list.sort_by(|a, b| {
            b.peak
                .partial_cmp(&a.peak)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.pid.cmp(&b.pid))
        });
        list
    }
}

#[cfg(not(windows))]
fn enumerate_wasapi_active_sessions() -> Vec<ActiveAudioSession> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn playback_interlock_triggers_on_edge_and_ignores_muted_or_unrelated_apps() {
        let monitored_names = vec![
            "msedge.exe".to_string(),
            "karta-native-host.exe".to_string(),
        ];

        let playing_edge = vec![ActiveAudioSession {
            pid: 4242,
            process_name: "msedge.exe".to_string(),
            state: AudioSessionState::Active,
            peak: 0.22,
        }];
        assert!(evaluate_karta_audio_playing(
            &playing_edge,
            &[],
            &monitored_names,
            DEFAULT_PEAK_THRESHOLD,
            false
        ));

        // Silent/paused Edge session (peak = 0.0) must NOT falsely block voice approval.
        let silent_edge = vec![ActiveAudioSession {
            pid: 4242,
            process_name: "msedge.exe".to_string(),
            state: AudioSessionState::Active,
            peak: 0.0,
        }];
        assert!(!evaluate_karta_audio_playing(
            &silent_edge,
            &[],
            &monitored_names,
            DEFAULT_PEAK_THRESHOLD,
            false
        ));

        // Explicit monitored PID triggers interlock even for another process name.
        let monitored_other = vec![ActiveAudioSession {
            pid: 7777,
            process_name: "custom_app.exe".to_string(),
            state: AudioSessionState::Active,
            peak: 0.15,
        }];
        assert!(evaluate_karta_audio_playing(
            &monitored_other,
            &[7777],
            &monitored_names,
            DEFAULT_PEAK_THRESHOLD,
            false
        ));
        assert!(!evaluate_karta_audio_playing(
            &monitored_other,
            &[],
            &monitored_names,
            DEFAULT_PEAK_THRESHOLD,
            false
        ));

        // Internal TTS playing flag always blocks approval.
        assert!(evaluate_karta_audio_playing(
            &[],
            &[],
            &monitored_names,
            DEFAULT_PEAK_THRESHOLD,
            true
        ));
    }

    #[test]
    fn live_wasapi_playback_status_runs_cleanly() {
        let status = query_playback_status(&[], None, None);
        assert!(!status.checked_at.is_empty());
        for s in &status.active_audio_sessions {
            assert!(s.peak >= 0.0 && s.peak <= 1.0);
        }
    }
}
