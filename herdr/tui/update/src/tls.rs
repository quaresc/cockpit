//! Whom cockpit's HTTPS trusts: what this machine trusts, so a company's proxy that signs with its own authority works.

use std::sync::LazyLock;

use ureq::tls::{RootCerts, TlsConfig};

/// The TLS setup of every cockpit request: the system's authorities, else the bundled ones on a Linux that has none.
pub fn config() -> TlsConfig {
    static ROOTS: LazyLock<RootCerts> = LazyLock::new(|| if system_has_roots() { RootCerts::PlatformVerifier } else { RootCerts::WebPki });
    TlsConfig::builder().root_certs(ROOTS.clone()).build()
}

/// Linux keeps its authorities in files (SSL_CERT_FILE names others), which a bare container can lack.
#[cfg(target_os = "linux")]
fn system_has_roots() -> bool {
    !rustls_native_certs::load_native_certs().certs.is_empty()
}

#[cfg(not(target_os = "linux"))]
fn system_has_roots() -> bool {
    true
}
