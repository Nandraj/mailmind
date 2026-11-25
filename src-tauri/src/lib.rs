mod actions;
mod attachments;
mod ai;
mod compose;
mod db;
mod embed;
mod folders;
mod mail;
mod models;
mod settings;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let db = db::Db::open(&dir.join("mailmind.db"))?;
            app.manage(db);
            // Scratch copies of attachments (forwards, restored drafts) only matter while composing.
            if let Ok(d) = app.path().app_cache_dir() { let _ = std::fs::remove_dir_all(d.join("attachments")); }
            app.manage(ai::AiCancel::default());
            #[cfg(target_os = "macos")]
            set_dock_icon();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            mail::add_account,
            mail::list_accounts,
            mail::remove_account,
            mail::sync_account,
            mail::list_messages,
            mail::get_message,
            mail::load_older,
            mail::count_messages,
            mail::list_message_ids,
            settings::get_settings,
            settings::set_setting,
            actions::apply_actions,
            actions::unsubscribe,
            actions::list_activity,
            actions::undo_action,
            ai::summarize_message,
            ai::propose_actions,
            ai::set_ai_cancel,
            compose::send_mail,
            compose::reply_context,
            compose::save_draft,
            compose::open_draft,
            compose::delete_draft,
            attachments::message_parts,
            attachments::save_attachment,
            attachments::attachment_info,
            compose::ai_suggest_replies,
            compose::ai_rewrite,
            compose::ai_draft,
            folders::folder_stats,
            embed::embed_pending,
            embed::semantic_search,
            models::list_models,
            models::save_model,
            models::delete_model,
            models::test_model,
            models::get_local_only,
            models::set_local_only,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// `tauri dev` runs a bare binary (not a .app bundle), so macOS would show a generic dock icon.
/// Setting it explicitly makes dev builds match the bundled app.
#[cfg(target_os = "macos")]
fn set_dock_icon() {
    use objc2::AnyThread;
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::{MainThreadMarker, NSData};
    let Some(mtm) = MainThreadMarker::new() else { return };
    let data = NSData::with_bytes(include_bytes!("../icons/icon.png"));
    if let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) {
        unsafe { NSApplication::sharedApplication(mtm).setApplicationIconImage(Some(&image)) };
    }
}
