//! sf's one redactor (../../src/redact.rs) for the sf-api Edge Function, where
//! what a chat or a cloud session sends comes in without a machine of the user's
//! to clean it first. The rules are the same file, compiled to WebAssembly; what
//! is missing is what only a machine has: the values of its variables and .env files.
//!
//! The host writes a JSON value into memory from `alloc` and calls `redact`,
//! which returns where the cleaned JSON is: its address in the high 32 bits, its
//! length in the low 32. Zero means the input was not JSON.

#[allow(dead_code)]
#[path = "../../src/js.rs"]
mod js;
#[allow(dead_code)]
#[path = "../../src/redact.rs"]
mod redact;
mod shellenv {
    /// No machine here, so no variables.
    pub fn vars() -> Vec<(String, String)> {
        Vec::new()
    }
}

thread_local! {
    /// Compiling the rules takes longer than using them, so once per instance.
    static REDACTOR: redact::Redactor = redact::Redactor::new();
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast()
}

/// # Safety
/// `ptr` and `len` are a block from `alloc` (or `redact`), given back once.
#[no_mangle]
pub unsafe extern "C" fn free(ptr: *mut u8, len: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
}

/// # Safety
/// `ptr` and `len` are a block from `alloc`, filled by the host; this frees it.
#[no_mangle]
pub unsafe extern "C" fn redact(ptr: *mut u8, len: usize) -> u64 {
    let input = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let Ok(value) = serde_json::from_slice(&input) else { return 0 };
    let clean = REDACTOR.with(|r| r.json(value)).to_string().into_bytes().into_boxed_slice();
    let n = clean.len();
    ((Box::into_raw(clean).cast::<u8>() as usize as u64) << 32) | n as u64
}
