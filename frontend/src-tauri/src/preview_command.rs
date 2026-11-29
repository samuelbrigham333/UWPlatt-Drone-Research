use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::python_bridge::frontend_bridge_command;

#[tauri::command]
pub fn generate_orthomosaic_preview(
    raster_path: String,

) -> Result<String, String>{

    //Convert the incoming TIFF path into a PathBuf.
    let raster = PathBuf::from(&raster_path);

    //Make sure the TIFF exists.
    if !raster.is_file(){
        return Err(format!("The raster file does not exist: {}", raster_path));
    }
    //create a dir for generated previews
    let preview_dir = std::env::temp_dir().join("orthomosaic_previews");

    std::fs::create_dir_all(&preview_dir).map_err(|e| format!("Failed to create preview directory: {}", e))?;

    //Give the preview a unique filename
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| format!("Failed to get current time: {}", e))?
        .as_millis();

    let output_path = preview_dir
        .join(format!("preview_{}.png", timestamp));
    
    //launch python
    let output = frontend_bridge_command()
        .arg("preview")
        .arg(&raster)
        .arg(&output_path)
        .output()
        .map_err(|e| format!("Failed to launch Python: {}", e))?;

    //check whether python succeeded
    if !output.status.success() {
        let error_message = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Python script failed: {}", error_message));
    }

    //verify that python actually created the PNG
    if !output_path.is_file() {
        return Err("Python finished, but the preview PNG was not found :(.".to_string()));
    }

    //Return the PNG path to React.
    Ok(output_path.to_string_lossy().to_string())
}



