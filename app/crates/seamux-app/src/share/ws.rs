//! A WebSocket codec (RFC 6455), just enough for the share server: the
//! opening handshake's accept key, and frames read and written over any
//! Read/Write. A client's frames must be masked; the server's never are.
//! Messages may arrive in fragments, with control frames (ping, close)
//! between them. Nothing here allocates more than MAX_MESSAGE for one message.
//!
//! The client side (a mask on writes, no mask expected on reads) is here too,
//! for the tests that drive the server as a browser would.

use std::io::{Read, Write};

use base64::Engine;

/// The GUID the handshake appends to the client's key (RFC 6455 1.3).
const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/// The largest message either side may send: a paste, or one tmux redraw
/// (frames.rs caps a frame at 4 MiB; a redraw is far smaller in practice).
pub const MAX_MESSAGE: usize = 4 << 20;

pub const OP_CONT: u8 = 0x0;
pub const OP_TEXT: u8 = 0x1;
pub const OP_BINARY: u8 = 0x2;
pub const OP_CLOSE: u8 = 0x8;
pub const OP_PING: u8 = 0x9;
pub const OP_PONG: u8 = 0xA;

/// Sec-WebSocket-Accept for a client's Sec-WebSocket-Key.
pub fn accept_key(key: &str) -> String {
    let mut h = sha1_smol::Sha1::new();
    h.update(key.trim().as_bytes());
    h.update(GUID.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(h.digest().bytes())
}

/// One frame as it came off the wire, unmasked.
#[derive(Debug, PartialEq)]
pub struct Frame {
    pub fin: bool,
    pub opcode: u8,
    pub payload: Vec<u8>,
}

/// A whole message: a text or binary payload put back together from its
/// fragments, or a control frame.
#[derive(Debug, PartialEq)]
pub enum Message {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    /// The close frame's status code, if it gave one.
    Close(Option<u16>),
}

fn bad(msg: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, msg.to_string())
}

/// Read one frame. `masked` is what the peer must do: true on the server
/// (a client's frames are masked, RFC 6455 5.1), false on the client.
pub fn read_frame(r: &mut impl Read, masked: bool) -> std::io::Result<Frame> {
    read_frame_max(r, masked, MAX_MESSAGE)
}

/// read_frame with a smaller cap: before a knock is checked, a peer gets
/// a few KiB, not MAX_MESSAGE.
pub fn read_frame_max(r: &mut impl Read, masked: bool, max: usize) -> std::io::Result<Frame> {
    let mut head = [0u8; 2];
    r.read_exact(&mut head)?;
    let fin = head[0] & 0x80 != 0;
    if head[0] & 0x70 != 0 {
        return Err(bad("reserved bits set"));
    }
    let opcode = head[0] & 0x0F;
    let has_mask = head[1] & 0x80 != 0;
    if has_mask != masked {
        return Err(bad(if masked { "client frame not masked" } else { "server frame masked" }));
    }
    let len = match head[1] & 0x7F {
        126 => {
            let mut b = [0u8; 2];
            r.read_exact(&mut b)?;
            u16::from_be_bytes(b) as u64
        }
        127 => {
            let mut b = [0u8; 8];
            r.read_exact(&mut b)?;
            u64::from_be_bytes(b)
        }
        n => n as u64,
    };
    let control = opcode & 0x8 != 0;
    if control && (len > 125 || !fin) {
        return Err(bad("control frame too long or fragmented"));
    }
    if len > max as u64 {
        return Err(bad("frame too large"));
    }
    let mut key = [0u8; 4];
    if has_mask {
        r.read_exact(&mut key)?;
    }
    // Grown as bytes arrive, never sized from the claimed length up front:
    // a peer that claims 4 MiB and sends nothing holds no memory for it.
    let mut payload = Vec::new();
    r.by_ref().take(len).read_to_end(&mut payload)?;
    if payload.len() as u64 != len {
        return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "frame cut short"));
    }
    if has_mask {
        for (i, b) in payload.iter_mut().enumerate() {
            *b ^= key[i % 4];
        }
    }
    Ok(Frame { fin, opcode, payload })
}

/// Write one final frame. `mask` is for a client (RFC 6455 says the server
/// never masks).
pub fn write_frame(w: &mut impl Write, opcode: u8, payload: &[u8], mask: Option<[u8; 4]>) -> std::io::Result<()> {
    let mut out = Vec::with_capacity(payload.len() + 14);
    out.push(0x80 | (opcode & 0x0F));
    let m = if mask.is_some() { 0x80 } else { 0 };
    match payload.len() {
        n if n < 126 => out.push(m | n as u8),
        n if n <= u16::MAX as usize => {
            out.push(m | 126);
            out.extend_from_slice(&(n as u16).to_be_bytes());
        }
        n => {
            out.push(m | 127);
            out.extend_from_slice(&(n as u64).to_be_bytes());
        }
    }
    match mask {
        Some(k) => {
            out.extend_from_slice(&k);
            out.extend(payload.iter().enumerate().map(|(i, b)| b ^ k[i % 4]));
        }
        None => out.extend_from_slice(payload),
    }
    w.write_all(&out)?;
    w.flush()
}

/// Read until one whole message: fragments are joined, and a control frame
/// that arrives between them is returned on its own (the fragments read so
/// far are kept in `partial` for the next call).
pub fn read_message(r: &mut impl Read, masked: bool, partial: &mut Option<(u8, Vec<u8>)>) -> std::io::Result<Message> {
    read_message_max(r, masked, partial, MAX_MESSAGE)
}

/// read_message with a cap on the whole message, fragments included.
pub fn read_message_max(r: &mut impl Read, masked: bool, partial: &mut Option<(u8, Vec<u8>)>, max: usize) -> std::io::Result<Message> {
    loop {
        let f = read_frame_max(r, masked, max)?;
        match f.opcode {
            OP_PING => return Ok(Message::Ping(f.payload)),
            OP_PONG => return Ok(Message::Pong(f.payload)),
            OP_CLOSE => {
                let code = (f.payload.len() >= 2).then(|| u16::from_be_bytes([f.payload[0], f.payload[1]]));
                return Ok(Message::Close(code));
            }
            OP_TEXT | OP_BINARY => {
                if partial.is_some() {
                    return Err(bad("new message inside a fragmented one"));
                }
                if f.fin {
                    return finish(f.opcode, f.payload);
                }
                *partial = Some((f.opcode, f.payload));
            }
            OP_CONT => {
                let Some((op, mut buf)) = partial.take() else { return Err(bad("continuation without a start")) };
                if buf.len() + f.payload.len() > max {
                    return Err(bad("message too large"));
                }
                buf.extend_from_slice(&f.payload);
                if f.fin {
                    return finish(op, buf);
                }
                *partial = Some((op, buf));
            }
            _ => return Err(bad("unknown opcode")),
        }
    }
}

fn finish(op: u8, payload: Vec<u8>) -> std::io::Result<Message> {
    if op == OP_TEXT {
        String::from_utf8(payload).map(Message::Text).map_err(|_| bad("text is not UTF-8"))
    } else {
        Ok(Message::Binary(payload))
    }
}

/// A close frame's payload: the status code, big-endian.
pub fn close_payload(code: u16) -> Vec<u8> {
    code.to_be_bytes().to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_rfc_example_key_gets_the_rfc_accept() {
        assert_eq!(accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    }

    fn round(payload: &[u8]) {
        let mut wire = Vec::new();
        write_frame(&mut wire, OP_BINARY, payload, Some([1, 2, 3, 4])).unwrap();
        let f = read_frame(&mut wire.as_slice(), true).unwrap();
        assert_eq!(f, Frame { fin: true, opcode: OP_BINARY, payload: payload.to_vec() });
    }

    #[test]
    fn every_length_form_round_trips_through_a_mask() {
        round(b"");
        round(b"hi");
        round(&vec![7u8; 125]);
        round(&vec![7u8; 126]);
        round(&vec![9u8; 70_000]);
    }

    #[test]
    fn the_server_refuses_an_unmasked_client_frame_and_the_client_a_masked_one() {
        let mut wire = Vec::new();
        write_frame(&mut wire, OP_TEXT, b"x", None).unwrap();
        assert!(read_frame(&mut wire.as_slice(), true).is_err());
        let mut wire = Vec::new();
        write_frame(&mut wire, OP_TEXT, b"x", Some([0, 0, 0, 1])).unwrap();
        assert!(read_frame(&mut wire.as_slice(), false).is_err());
    }

    #[test]
    fn a_frame_over_the_cap_is_refused_before_its_payload_is_read() {
        // Header only: 127 form, length MAX+1, masked. No payload follows.
        let mut wire = vec![0x82, 0x80 | 127];
        wire.extend_from_slice(&((MAX_MESSAGE as u64) + 1).to_be_bytes());
        assert!(read_frame(&mut wire.as_slice(), true).is_err());
    }

    #[test]
    fn a_small_cap_refuses_a_message_its_fragments_push_past_it() {
        let k = Some([1, 2, 3, 4]);
        let mut wire = Vec::new();
        let mut first = Vec::new();
        write_frame(&mut first, OP_TEXT, &[b'a'; 60], k).unwrap();
        first[0] &= 0x7F;
        wire.extend(first);
        write_frame(&mut wire, OP_CONT, &[b'b'; 60], k).unwrap();
        assert!(read_message_max(&mut wire.as_slice(), true, &mut None, 100).is_err());
        assert!(read_message_max(&mut wire.as_slice(), true, &mut None, 200).is_ok());
    }

    #[test]
    fn a_frame_cut_short_is_an_error_not_a_short_payload() {
        let mut wire = Vec::new();
        write_frame(&mut wire, OP_BINARY, &[5u8; 300], Some([1, 1, 1, 1])).unwrap();
        wire.truncate(wire.len() - 10);
        assert!(read_frame(&mut wire.as_slice(), true).is_err());
    }

    #[test]
    fn fragments_join_and_a_ping_between_them_comes_out_first() {
        let k = Some([9, 8, 7, 6]);
        let mut wire = Vec::new();
        // First fragment (fin clear), a ping, then the final continuation.
        let mut first = Vec::new();
        write_frame(&mut first, OP_TEXT, b"hel", k).unwrap();
        first[0] &= 0x7F;
        wire.extend(first);
        write_frame(&mut wire, OP_PING, b"p", k).unwrap();
        let mut last = Vec::new();
        write_frame(&mut last, OP_CONT, b"lo", k).unwrap();
        wire.extend(last);
        let mut r = wire.as_slice();
        let mut partial = None;
        assert_eq!(read_message(&mut r, true, &mut partial).unwrap(), Message::Ping(b"p".to_vec()));
        assert_eq!(read_message(&mut r, true, &mut partial).unwrap(), Message::Text("hello".into()));
    }

    #[test]
    fn a_close_carries_its_code_and_a_fragmented_ping_is_refused() {
        let mut wire = Vec::new();
        write_frame(&mut wire, OP_CLOSE, &close_payload(1000), Some([1, 1, 1, 1])).unwrap();
        assert_eq!(read_message(&mut wire.as_slice(), true, &mut None).unwrap(), Message::Close(Some(1000)));
        let mut wire = Vec::new();
        write_frame(&mut wire, OP_PING, b"", Some([1, 1, 1, 1])).unwrap();
        wire[0] &= 0x7F;
        assert!(read_frame(&mut wire.as_slice(), true).is_err());
    }
}
