use std::env;
use std::path::PathBuf;
use std::process::Command;

pub(crate) fn frontend_bridge_command() -> Command {
    let root = env::var_os("ODM_REPO_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.."));

    let venv_python = if cfg!(windows) {
        root.join(".venv/Scripts/python.exe")
    } else {
        root.join(".venv/bin/python")
    };

    let python = env::var_os("ODM_PYTHON").unwrap_or_else(|| {
        if venv_python.is_file() {
            venv_python.into_os_string()
        } else if cfg!(windows) {
            "python".into()
        } else {
            "python3".into()
        }
    });

    let mut command = Command::new(python);
    command
        .current_dir(root)
        .args(["-m", "ODM.frontend_bridge"]);
    command
}

#[tauri::command]
pub async fn inspect_superpixel(
    labels_path: String,
    rgb_path: String,
    csv_path: String,
    row: u32,
    col: u32,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let output = frontend_bridge_command()
            .arg("inspect-superpixel")
            .arg(labels_path)
            .arg(rgb_path)
            .arg(csv_path)
            .arg(row.to_string())
            .arg(col.to_string())
            .output()
            .map_err(|error| format!("Could not start Python for superpixel inspection: {error}"))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let detail = stderr.lines().rfind(|line| !line.trim().is_empty());
            return Err(match detail {
                Some(detail) => format!("Superpixel inspection failed: {}", detail.trim()),
                None => format!("Superpixel inspection failed ({})", output.status),
            });
        }

        serde_json::from_slice(&output.stdout)
            .map_err(|error| format!("Invalid JSON from superpixel inspection: {error}"))
    })
    .await
    .map_err(|error| format!("Superpixel inspection task failed: {error}"))?
}
