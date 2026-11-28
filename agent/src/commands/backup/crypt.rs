//! age encryption of dumps (to the team's X25519 recipient) and decryption at restore time.
//! Plaintext only ever exists in memory buffers.

use std::io::{self, Read, Write};
use std::str::FromStr;

use sha2::{Digest, Sha256};

pub fn parse_recipient(key: &str) -> Result<age::x25519::Recipient, String> {
    age::x25519::Recipient::from_str(key.trim()).map_err(|e| format!("invalid age public key: {e}"))
}

pub fn parse_identity(key: &str) -> Result<age::x25519::Identity, String> {
    // The error message of the age crate could echo the key, so keep it generic.
    age::x25519::Identity::from_str(key.trim()).map_err(|_| "invalid age identity".to_string())
}

/// Hashes and counts everything written through it.
pub struct HashingWriter<W> {
    inner: W,
    hasher: Sha256,
    size: u64,
}

impl<W: Write> HashingWriter<W> {
    pub fn new(inner: W) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
            size: 0,
        }
    }

    /// Flushes and returns the inner writer, hex SHA-256 and byte count.
    pub fn finish(mut self) -> io::Result<(W, String, u64)> {
        self.inner.flush()?;
        Ok((self.inner, hex::encode(self.hasher.finalize()), self.size))
    }
}

impl<W: Write> Write for HashingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.hasher.update(&buf[..n]);
        self.size += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// Encrypts `plaintext` into `out`. Returns `out`, the ciphertext SHA-256 and size.
pub fn encrypt<W: Write>(
    recipient: &age::x25519::Recipient,
    plaintext: &mut dyn Read,
    out: W,
) -> io::Result<(W, String, u64)> {
    let encryptor =
        age::Encryptor::with_recipients(std::iter::once(recipient as &dyn age::Recipient))
            .map_err(io::Error::other)?;
    let mut stream = encryptor.wrap_output(HashingWriter::new(out))?;
    io::copy(plaintext, &mut stream)?;
    stream.finish()?.finish()
}

/// Decrypts `ciphertext` into `out` and returns the plaintext size. age authenticates every
/// chunk, so a wrong key or tampered file fails here.
pub fn decrypt(
    identity: &age::x25519::Identity,
    ciphertext: impl Read,
    out: &mut dyn Write,
) -> io::Result<u64> {
    let mut reader = decrypting_reader(identity, ciphertext)?;
    io::copy(&mut reader, out)
}

pub fn decrypting_reader<R: Read>(
    identity: &age::x25519::Identity,
    ciphertext: R,
) -> io::Result<impl Read> {
    let decryptor = age::Decryptor::new(ciphertext).map_err(io::Error::other)?;
    decryptor
        .decrypt(std::iter::once(identity as &dyn age::Identity))
        .map_err(io::Error::other)
}

#[cfg(test)]
mod tests {
    use super::*;
    use age::secrecy::ExposeSecret;

    #[test]
    fn round_trip() {
        let identity = age::x25519::Identity::generate();
        let recipient = parse_recipient(&identity.to_public().to_string()).unwrap();
        let identity = parse_identity(identity.to_string().expose_secret()).unwrap();

        let plaintext: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let (ciphertext, sha, size) =
            encrypt(&recipient, &mut plaintext.as_slice(), Vec::new()).unwrap();
        assert_eq!(size, ciphertext.len() as u64);
        assert_eq!(sha, hex::encode(Sha256::digest(&ciphertext)));
        assert!(ciphertext.starts_with(b"age-encryption.org/v1"));

        let mut out = Vec::new();
        let n = decrypt(&identity, ciphertext.as_slice(), &mut out).unwrap();
        assert_eq!(n, plaintext.len() as u64);
        assert_eq!(out, plaintext);
    }

    #[test]
    fn wrong_identity_or_tampering_fails() {
        let identity = age::x25519::Identity::generate();
        let (mut ciphertext, _, _) =
            encrypt(&identity.to_public(), &mut &b"secret dump"[..], Vec::new()).unwrap();

        let other = age::x25519::Identity::generate();
        assert!(decrypt(&other, ciphertext.as_slice(), &mut Vec::new()).is_err());

        let last = ciphertext.len() - 1;
        ciphertext[last] ^= 1;
        assert!(decrypt(&identity, ciphertext.as_slice(), &mut Vec::new()).is_err());
    }

    #[test]
    fn rejects_malformed_keys() {
        assert!(parse_recipient("age1notakey").is_err());
        let Err(err) = parse_identity("AGE-SECRET-KEY-1EXAMPLE") else {
            panic!("accepted a malformed identity");
        };
        assert!(!err.contains("EXAMPLE"));
    }
}
