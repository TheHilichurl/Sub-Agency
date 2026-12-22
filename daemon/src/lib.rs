#![recursion_limit = "256"]

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const APP_WINDOW_TITLE: &str = concat!("OrbitAgents v", env!("CARGO_PKG_VERSION"));

pub mod blindbox;
pub mod bootstrap;
pub mod broker;
pub mod config;
pub mod crud;
pub mod dap;
pub mod desktop;
pub mod lock;
pub mod mcp;
pub mod mcp_client;
pub mod native_msg;
pub mod ocr;
pub mod skills;
pub mod storage;
