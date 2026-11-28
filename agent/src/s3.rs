//! Minimal S3 client: SigV4-signed single-part PUT from a file and streaming GET to a file.
//! Works with AWS, Cloudflare R2, Backblaze B2 and MinIO (virtual-hosted or path-style).

use std::path::Path;

use anyhow::{Context, bail};
use futures_util::StreamExt;
use hmac::{KeyInit, Mac};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::protocol::S3Target;

type HmacSha256 = hmac::Hmac<Sha256>;

/// Largest object a single PUT accepts.
pub const MAX_PUT_BYTES: u64 = 5 * 1024 * 1024 * 1024;

pub const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// ---------------------------------------------------------------------------
// SigV4
// ---------------------------------------------------------------------------

pub struct SigningInput<'a> {
    pub method: &'a str,
    /// Already URI-encoded path, e.g. `/bucket/my%20key`.
    pub canonical_uri: &'a str,
    /// Already encoded and sorted query string, without `?`.
    pub canonical_query: &'a str,
    /// Header names in any case; values are trimmed. Every header given is signed.
    pub headers: &'a [(&'a str, &'a str)],
    pub payload_sha256: &'a str,
    pub region: &'a str,
    pub service: &'a str,
    /// `YYYYMMDDTHHMMSSZ`
    pub amz_date: &'a str,
    pub access_key_id: &'a str,
    pub secret_access_key: &'a str,
}

pub struct Signed {
    pub canonical_request: String,
    pub string_to_sign: String,
    pub signature: String,
    pub authorization: String,
}

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC takes any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

pub fn sign(input: &SigningInput<'_>) -> Signed {
    let mut headers: Vec<(String, String)> = input
        .headers
        .iter()
        .map(|(k, v)| {
            let value = v.split_whitespace().collect::<Vec<_>>().join(" ");
            (k.to_ascii_lowercase(), value)
        })
        .collect();
    headers.sort();
    let canonical_headers: String = headers.iter().map(|(k, v)| format!("{k}:{v}\n")).collect();
    let signed_headers = headers
        .iter()
        .map(|(k, _)| k.as_str())
        .collect::<Vec<_>>()
        .join(";");

    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        input.method,
        input.canonical_uri,
        input.canonical_query,
        canonical_headers,
        signed_headers,
        input.payload_sha256
    );
    let date = &input.amz_date[..8];
    let scope = format!("{date}/{}/{}/aws4_request", input.region, input.service);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{scope}\n{}",
        input.amz_date,
        sha256_hex(canonical_request.as_bytes())
    );

    let k_date = hmac(
        format!("AWS4{}", input.secret_access_key).as_bytes(),
        date.as_bytes(),
    );
    let k_region = hmac(&k_date, input.region.as_bytes());
    let k_service = hmac(&k_region, input.service.as_bytes());
    let k_signing = hmac(&k_service, b"aws4_request");
    let signature = hex::encode(hmac(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        input.access_key_id
    );
    Signed {
        canonical_request,
        string_to_sign,
        signature,
        authorization,
    }
}

/// URI-encodes per SigV4: everything except unreserved characters, and `/` when `keep_slash`.
pub fn uri_encode(input: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char)
            }
            b'/' if keep_slash => out.push('/'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub fn amz_date(now: time::OffsetDateTime) -> String {
    let now = now.to_offset(time::UtcOffset::UTC);
    format!(
        "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    )
}

// ---------------------------------------------------------------------------
// Addressing
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
pub struct ObjectAddress {
    pub url: String,
    /// Value of the `Host` header (includes a non-default port).
    pub host: String,
    pub canonical_uri: String,
}

pub fn object_address(target: &S3Target, key: &str) -> anyhow::Result<ObjectAddress> {
    if key.is_empty() {
        bail!("empty object key");
    }
    if target.bucket.is_empty() {
        bail!("empty bucket");
    }
    let endpoint = url::Url::parse(&target.endpoint)
        .with_context(|| format!("invalid S3 endpoint {}", target.endpoint))?;
    let scheme = endpoint.scheme();
    if scheme != "https" && scheme != "http" {
        bail!("S3 endpoint must be http(s): {}", target.endpoint);
    }
    let endpoint_host = endpoint
        .host_str()
        .context("S3 endpoint has no host")?
        .to_string();
    let port = endpoint.port().map(|p| format!(":{p}")).unwrap_or_default();
    let base_path = endpoint.path().trim_end_matches('/');
    let encoded_key = uri_encode(key.trim_start_matches('/'), true);

    let (host, canonical_uri) = if target.path_style {
        (
            format!("{endpoint_host}{port}"),
            format!(
                "{base_path}/{}/{encoded_key}",
                uri_encode(&target.bucket, false)
            ),
        )
    } else {
        (
            format!("{}.{endpoint_host}{port}", target.bucket),
            format!("{base_path}/{encoded_key}"),
        )
    };
    Ok(ObjectAddress {
        url: format!("{scheme}://{host}{canonical_uri}"),
        host,
        canonical_uri,
    })
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

fn client() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(30))
        .build()?)
}

fn signed_request(
    client: &reqwest::Client,
    target: &S3Target,
    method: reqwest::Method,
    key: &str,
    payload_sha256: &str,
) -> anyhow::Result<reqwest::RequestBuilder> {
    let address = object_address(target, key)?;
    let date = amz_date(time::OffsetDateTime::now_utc());
    let signed = sign(&SigningInput {
        method: method.as_str(),
        canonical_uri: &address.canonical_uri,
        canonical_query: "",
        headers: &[
            ("host", &address.host),
            ("x-amz-content-sha256", payload_sha256),
            ("x-amz-date", &date),
        ],
        payload_sha256,
        region: &target.region,
        service: "s3",
        amz_date: &date,
        access_key_id: &target.access_key_id,
        secret_access_key: &target.secret_access_key,
    });
    Ok(client
        .request(method, &address.url)
        .header("x-amz-content-sha256", payload_sha256)
        .header("x-amz-date", date)
        .header("authorization", signed.authorization))
}

async fn error_for(response: reqwest::Response, what: &str) -> anyhow::Error {
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    let body: String = body.chars().take(1024).collect();
    anyhow::anyhow!("S3 {what} failed with {status}: {body}")
}

/// SHA-256 (hex) and size of a file.
pub async fn sha256_file(path: &Path) -> anyhow::Result<(String, u64)> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut size = 0u64;
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        size += n as u64;
    }
    Ok((hex::encode(hasher.finalize()), size))
}

/// Uploads a file with one PUT. `payload_sha256` and `size` must describe the file.
pub async fn put_object(
    target: &S3Target,
    key: &str,
    path: &Path,
    payload_sha256: &str,
    size: u64,
) -> anyhow::Result<()> {
    if size > MAX_PUT_BYTES {
        bail!("{size} bytes is over the 5 GiB single-PUT limit");
    }
    let file = tokio::fs::File::open(path).await?;
    let stream = futures_util::stream::unfold(file, |mut file| async move {
        let mut buf = vec![0u8; 256 * 1024];
        match file.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<_, std::io::Error>(bytes::Bytes::from(buf)), file))
            }
            Err(e) => Some((Err(e), file)),
        }
    });
    let client = client()?;
    let response = signed_request(&client, target, reqwest::Method::PUT, key, payload_sha256)?
        .header(reqwest::header::CONTENT_LENGTH, size)
        .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
        .body(reqwest::Body::wrap_stream(stream))
        .send()
        .await
        .context("S3 upload request failed")?;
    if !response.status().is_success() {
        return Err(error_for(response, "upload").await);
    }
    Ok(())
}

/// Downloads an object into `path` (created or truncated). Returns the byte count.
pub async fn get_object(target: &S3Target, key: &str, path: &Path) -> anyhow::Result<u64> {
    let client = client()?;
    let response = signed_request(&client, target, reqwest::Method::GET, key, EMPTY_SHA256)?
        .send()
        .await
        .context("S3 download request failed")?;
    if !response.status().is_success() {
        return Err(error_for(response, "download").await);
    }
    let mut file = tokio::fs::File::create(path).await?;
    let mut stream = response.bytes_stream();
    let mut size = 0u64;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.context("S3 download interrupted")?;
        size += chunk.len() as u64;
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    Ok(size)
}

#[cfg(test)]
mod tests {
    use super::*;

    // From AWS's SigV4 test suite (aws-sig-v4-test-suite).
    const SUITE_KEY: &str = "AKIDEXAMPLE";
    const SUITE_SECRET: &str = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";

    fn suite(method: &str, uri: &str, query: &str) -> Signed {
        sign(&SigningInput {
            method,
            canonical_uri: uri,
            canonical_query: query,
            headers: &[
                ("Host", "example.amazonaws.com"),
                ("X-Amz-Date", "20150830T123600Z"),
            ],
            payload_sha256: EMPTY_SHA256,
            region: "us-east-1",
            service: "service",
            amz_date: "20150830T123600Z",
            access_key_id: SUITE_KEY,
            secret_access_key: SUITE_SECRET,
        })
    }

    #[test]
    fn suite_get_vanilla() {
        let s = suite("GET", "/", "");
        assert_eq!(
            s.string_to_sign,
            "AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\nbb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63"
        );
        assert_eq!(
            s.signature,
            "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
        );
        assert_eq!(
            s.authorization,
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
        );
    }

    #[test]
    fn suite_get_vanilla_query_order() {
        let s = suite("GET", "/", "Param1=value1&Param2=value2");
        assert_eq!(
            s.signature,
            "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500"
        );
    }

    // Examples from the S3 documentation, "Signature Calculations for the Authorization
    // Header: Transferring Payload in a Single Chunk".
    const S3_KEY: &str = "AKIAIOSFODNN7EXAMPLE";
    const S3_SECRET: &str = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

    #[test]
    fn s3_get_object_example() {
        let s = sign(&SigningInput {
            method: "GET",
            canonical_uri: "/test.txt",
            canonical_query: "",
            headers: &[
                ("Host", "examplebucket.s3.amazonaws.com"),
                ("Range", "bytes=0-9"),
                ("x-amz-content-sha256", EMPTY_SHA256),
                ("x-amz-date", "20130524T000000Z"),
            ],
            payload_sha256: EMPTY_SHA256,
            region: "us-east-1",
            service: "s3",
            amz_date: "20130524T000000Z",
            access_key_id: S3_KEY,
            secret_access_key: S3_SECRET,
        });
        assert_eq!(
            s.signature,
            "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
    }

    #[test]
    fn s3_put_object_example() {
        let payload = sha256_hex(b"Welcome to Amazon S3.");
        assert_eq!(
            payload,
            "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072"
        );
        let s = sign(&SigningInput {
            method: "PUT",
            canonical_uri: &format!("/{}", uri_encode("test$file.text", true)),
            canonical_query: "",
            headers: &[
                ("Host", "examplebucket.s3.amazonaws.com"),
                ("Date", "Fri, 24 May 2013 00:00:00 GMT"),
                ("x-amz-date", "20130524T000000Z"),
                ("x-amz-storage-class", "REDUCED_REDUNDANCY"),
                ("x-amz-content-sha256", &payload),
            ],
            payload_sha256: &payload,
            region: "us-east-1",
            service: "s3",
            amz_date: "20130524T000000Z",
            access_key_id: S3_KEY,
            secret_access_key: S3_SECRET,
        });
        assert!(s.canonical_request.starts_with("PUT\n/test%24file.text\n"));
        assert_eq!(
            s.signature,
            "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd"
        );
    }

    fn target(endpoint: &str, path_style: bool) -> S3Target {
        S3Target {
            endpoint: endpoint.into(),
            region: "auto".into(),
            bucket: "backups".into(),
            access_key_id: "k".into(),
            secret_access_key: "s".into(),
            path_style,
        }
    }

    #[test]
    fn virtual_hosted_address() {
        let a = object_address(
            &target("https://s3.eu-central-1.amazonaws.com", false),
            "clify/db/2026-11-28T03:00:00Z.age",
        )
        .unwrap();
        assert_eq!(a.host, "backups.s3.eu-central-1.amazonaws.com");
        assert_eq!(a.canonical_uri, "/clify/db/2026-11-28T03%3A00%3A00Z.age");
        assert_eq!(
            a.url,
            "https://backups.s3.eu-central-1.amazonaws.com/clify/db/2026-11-28T03%3A00%3A00Z.age"
        );
    }

    #[test]
    fn path_style_address_keeps_port() {
        let a = object_address(&target("http://minio.local:9000/", true), "a b/c.age").unwrap();
        assert_eq!(a.host, "minio.local:9000");
        assert_eq!(a.canonical_uri, "/backups/a%20b/c.age");
        assert_eq!(a.url, "http://minio.local:9000/backups/a%20b/c.age");
    }

    #[test]
    fn rejects_bad_endpoints() {
        assert!(object_address(&target("ftp://x", true), "k").is_err());
        assert!(object_address(&target("not a url", true), "k").is_err());
        assert!(object_address(&target("https://x", true), "").is_err());
    }

    #[test]
    fn formats_amz_date() {
        let t = time::OffsetDateTime::from_unix_timestamp(1440938160).unwrap();
        assert_eq!(amz_date(t), "20150830T123600Z");
    }
}
