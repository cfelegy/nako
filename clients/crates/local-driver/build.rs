fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=macos.m");
        println!("cargo:rerun-if-changed=permissions.m");
        let source = std::env::current_dir().unwrap();
        // Zig's compiler probes write a.o in the working directory.
        std::env::set_current_dir(std::env::var_os("OUT_DIR").unwrap()).unwrap();
        cc::Build::new()
            .file(source.join("macos.m"))
            .file(source.join("permissions.m"))
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("nako_capture");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
}
