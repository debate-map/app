#[cfg(unix)]
use pyroscope::{
	PyroscopeAgent,
	backend::{BackendConfig, PprofConfig, pprof_backend},
	pyroscope::{PyroscopeAgentBuilder, PyroscopeAgentReady, PyroscopeConfig},
};

use dotenvy::dotenv;
use graphlink_rust::{DataAnchorFor1, MTX_GLOBAL_MESSAGE_SENDER_AND_RECEIVER, MtxData, MtxDataWithExtraInfo, MtxGlobalMsg, simplify_backtrace_str};
use rust_shared::{
	domains::{get_env, is_prod},
	flume,
	links::app_server_to_monitor_backend::Message_ASToMB,
	once_cell::sync::OnceCell,
	sentry::{self, ClientInitGuard},
	tokio,
	utils::type_aliases::{FReceiver, FSender},
};
use std::{alloc::System, backtrace::Backtrace, env, panic};
use tracing::{error, info};

use crate::{
	links::monitor_backend_link::MESSAGE_SENDER_TO_MONITOR_BACKEND,
	router::in_debugger,
	utils::general::{logging::set_up_logging, mem_alloc::Trallocator},
};

#[global_allocator]
pub static GLOBAL: Trallocator<System> = Trallocator::new(System);

pub fn set_up_globals() -> Option<ClientInitGuard> {
	//panic::always_abort();
	panic::set_hook(Box::new(|info| {
		// do a simple println! first, to confirm our handler started running
		println!("Got panic.");
		// now do basic log of raw info, in case the panic occurred within the logging-system
		println!("Panic info:{} [see next log-message for stack-trace]", info);

		//let stacktrace = Backtrace::capture();
		let stacktrace = Backtrace::force_capture();
		// temp fix: when using the LLDB debugger, we have to avoid using simplify_backtrace_str, as it causes a (hard to understand) error atm
		let stacktrace_str_simplified = if in_debugger() {
			stacktrace.to_string()
		} else {
			simplify_backtrace_str(stacktrace.to_string(), true)
		};

		error!("Panic stack-trace:\n==========\n{}", stacktrace_str_simplified);
		std::process::abort();
	}));

	dotenv().ok(); // load the environment variables from the ".env" file

	let sentry_guard = set_up_sentry();
	set_up_logging();
	set_up_mtx_handler();

	GLOBAL.reset();
	info!("Memory used: {} bytes", GLOBAL.get());

	sentry_guard
}

#[cfg(unix)]
pub fn set_up_globals_linux() -> PyroscopeAgent<PyroscopeAgentReady> {
	// configure pprof (profiling backend) + pyroscope
	let pprof_config = PprofConfig { sample_rate: 100 };
	let backend_impl = pprof_backend(pprof_config, BackendConfig::default());
	let defaults = PyroscopeConfig::default();
	let agent = PyroscopeAgentBuilder::new("http://pyroscope.monitoring.svc.cluster.local:4040/", "app-server", 100, defaults.spy_name, defaults.spy_version, backend_impl).build().unwrap();
	agent
}
#[cfg(not(unix))]
pub fn set_up_globals_linux() -> Option<bool> {
	None
}

fn set_up_sentry() -> Option<ClientInitGuard> {
	if is_prod() {
		// sentry's ClientOptions is non_exhaustive now, so it can't be built with { .. } anymore
		let mut options = sentry::ClientOptions::default();
		options.release = sentry::release_name!();
		options.environment = Some(get_env().into());
		// added integrations: tracing (see logging.rs)
		Some(sentry::init(("https://40c1e4f57e8b4bbeb1e5b0cf11abf9e9@o72324.ingest.sentry.io/155432", options)))
	} else {
		None
	}
}

fn set_up_mtx_handler() {
	let (msg_sender, msg_receiver): (FSender<MtxGlobalMsg>, FReceiver<MtxGlobalMsg>) = flume::unbounded();
	let msg_receiver_clone = msg_receiver.clone();
	MTX_GLOBAL_MESSAGE_SENDER_AND_RECEIVER.set((msg_sender, msg_receiver)).unwrap();

	tokio::spawn(async move {
		loop {
			let msg = msg_receiver_clone.recv_async().await.unwrap();
			match msg {
				MtxGlobalMsg::NotifyMtxDataPossiblyChanged(mtx_data) => {
					try_send_mtx_data_to_monitor_backend(mtx_data).await;
				},
			}
		}
	});
}

async fn try_send_mtx_data_to_monitor_backend(mtx_data: MtxDataWithExtraInfo) {
	if &Some(mtx_data.data_as_str) != &mtx_data.last_data_as_str {
		let mtx_simple = MtxData { id: mtx_data.id, section_lifetimes: mtx_data.section_lifetimes };
		if let Err(err) = MESSAGE_SENDER_TO_MONITOR_BACKEND.0.broadcast(Message_ASToMB::MtxEntryDone { mtx: mtx_simple }).await {
			error!("Errored while broadcasting MtxEntryDone message. @error:{}", err);
		}
	}
}
