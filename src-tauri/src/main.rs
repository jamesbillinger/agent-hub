// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(not(target_os = "ios"))]
    agent_hub_lib::run_keeper_if_asked();
    agent_hub_lib::run()
}
