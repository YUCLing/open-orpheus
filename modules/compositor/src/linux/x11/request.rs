//! Shared builders for requests the proxy injects over the X11 connection.

use super::codec::{OP_CHANGE_PROPERTY, OP_INTERN_ATOM, OP_QUERY_EXTENSION, write_u16, write_u32};
use super::state::X11Conn;

/// `InternAtom(name, only_if_exists = False)`, recording the reply for `module`.
pub(crate) fn intern_atom(
    conn: &mut X11Conn,
    name: &str,
    module: &'static str,
    kind: u16,
) -> Vec<u8> {
    let padded = (name.len() + 3) & !3;
    let mut request = vec![0u8; 8 + padded];
    request[0] = OP_INTERN_ATOM;
    write_u16(&mut request[2..4], ((8 + padded) / 4) as u16, conn.is_le);
    write_u16(&mut request[4..6], name.len() as u16, conn.is_le);
    request[8..8 + name.len()].copy_from_slice(name.as_bytes());
    conn.record_injected(module, kind);
    request
}

/// `QueryExtension(name)`, recording the reply for `module`.
pub(crate) fn query_extension(
    conn: &mut X11Conn,
    name: &str,
    module: &'static str,
    kind: u16,
) -> Vec<u8> {
    let padded = (name.len() + 3) & !3;
    let mut request = [0u8; 8];
    request[0] = OP_QUERY_EXTENSION;
    write_u16(&mut request[2..4], ((8 + padded) / 4) as u16, conn.is_le);
    write_u16(&mut request[4..6], name.len() as u16, conn.is_le);
    let mut bytes = request.to_vec();
    bytes.resize(8 + padded, 0);
    bytes[8..8 + name.len()].copy_from_slice(name.as_bytes());
    conn.record_injected(module, kind);
    bytes
}

/// A `ChangeProperty` request with 32-bit values, in the client's byte order.
pub(crate) fn change_property(
    conn: &X11Conn,
    window: u32,
    property: u32,
    property_type: u32,
    values: &[u32],
) -> Vec<u8> {
    let mut request = vec![0u8; 24 + values.len() * 4];
    request[0] = OP_CHANGE_PROPERTY;
    request[1] = 0; // Replace
    write_u16(
        &mut request[2..4],
        ((24 + values.len() * 4) / 4) as u16,
        conn.is_le,
    );
    write_u32(&mut request[4..8], window, conn.is_le);
    write_u32(&mut request[8..12], property, conn.is_le);
    write_u32(&mut request[12..16], property_type, conn.is_le);
    request[16] = 32; // format
    write_u32(&mut request[20..24], values.len() as u32, conn.is_le);
    for (index, value) in values.iter().enumerate() {
        let offset = 24 + index * 4;
        write_u32(&mut request[offset..offset + 4], *value, conn.is_le);
    }
    request
}
