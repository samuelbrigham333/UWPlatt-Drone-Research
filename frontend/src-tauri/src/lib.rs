mod preview_command;
mod python_bridge;

#[tauri::command]
fn read_labels_csv(path: String) -> Result<String, String> {
    let file = std::path::Path::new(&path);
    if !file.is_absolute() || path.replace('\\', "/").starts_with("//")
        || !path.to_ascii_lowercase().ends_with(".csv") {
        return Err("Enter a full local CSV path.".into());
    }
    let info = file.metadata().map_err(|e| e.to_string())?;
    if !info.is_file() || info.len() > 32 * 1024 * 1024 {
        return Err("Choose a labels CSV up to 32 MB.".into());
    }
    let csv = std::fs::read_to_string(file).map_err(|e| e.to_string())?;
    if csv.trim_start_matches('\u{feff}').lines().next() != Some("run_id,raster_id,class_name") {
        return Err("Choose a labels CSV exported by this workspace.".into());
    }
    Ok(csv)
}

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
      read_labels_csv,
      preview_command::generate_orthomosaic_preview,
      python_bridge::inspect_superpixel,
    ])
    .run(tauri::generate_context!())
    .expect("error while building tauri application");
}
