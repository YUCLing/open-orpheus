//! Cross-interface Wayland services.
//!
//! These mechanisms span several interfaces and therefore cannot belong to a
//! single interface family: the role transaction, converted-window shadowing,
//! object-id bookkeeping and layer-role conversion.

pub(crate) mod conversion;
pub(crate) mod objects;
pub(crate) mod role;
pub(crate) mod shadow;
