use std::io;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const DEFAULT_MAX_NATIVE_FRAME_BYTES: usize = 1024 * 1024; // 1 MB Chrome Native Messaging cap

/// Reads a single 4-byte little-endian length-prefixed UTF-8 frame.
/// Returns `Ok(None)` on clean EOF at frame boundary.
pub async fn read_native_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }

    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "native frame length cannot be 0",
        ));
    }
    if len > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("native frame length {len} exceeds max_bytes {max_bytes}"),
        ));
    }

    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    Ok(Some(payload))
}

/// Writes a single 4-byte little-endian length-prefixed payload.
pub async fn write_native_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    payload: &[u8],
) -> io::Result<()> {
    let len: u32 = payload.len().try_into().map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidInput, "native frame exceeds u32::MAX")
    })?;
    writer.write_all(&len.to_le_bytes()).await?;
    writer.write_all(payload).await?;
    writer.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn round_trip_4byte_le_framing() {
        let (mut w, mut r) = tokio::io::duplex(4096);
        let msg = br#"{"type":"HEARTBEAT","slot_id":"s1"}"#;
        write_native_frame(&mut w, msg).await.unwrap();
        drop(w);

        let frame = read_native_frame(&mut r, DEFAULT_MAX_NATIVE_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame, msg);

        let eof = read_native_frame(&mut r, DEFAULT_MAX_NATIVE_FRAME_BYTES)
            .await
            .unwrap();
        assert!(eof.is_none());
    }

    #[tokio::test]
    async fn rejects_oversized_frame() {
        let (mut w, mut r) = tokio::io::duplex(128);
        w.write_all(&(2_000_000u32).to_le_bytes()).await.unwrap();
        let err = read_native_frame(&mut r, DEFAULT_MAX_NATIVE_FRAME_BYTES)
            .await
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }
}
