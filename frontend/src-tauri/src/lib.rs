mod preview_command;
mod python_bridge;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      preview_command::generate_orthomosaic_preview,
      python_bridge::inspect_superpixel,
    ])
    .run(tauri::generate_context!())
    .expect("error while building tauri application");
}
