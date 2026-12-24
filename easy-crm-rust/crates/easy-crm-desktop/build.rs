use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=app.rc");
    println!("cargo:rerun-if-changed=app.ico");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "windows" {
        let out_dir = env::var("OUT_DIR").unwrap();
        let res_path = Path::new(&out_dir).join("app.res");

        let windres_cmd = if Command::new("windres").arg("--version").output().is_ok() {
            PathBuf::from("windres")
        } else {
            PathBuf::from(r"C:\Users\user\.gemini\antigravity\scratch\w64devkit\w64devkit\bin\windres.exe")
        };

        if let Ok(status) = Command::new(&windres_cmd)
            .args(&["app.rc", "-O", "coff", "-o", res_path.to_str().unwrap()])
            .status()
        {
            if status.success() {
                println!("cargo:rustc-link-arg={}", res_path.display());
            }
        }
    }
}
