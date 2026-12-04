//! iCloud Keychain as the record store for AI-service sync on Apple devices
//! (`credential_sync.rs`, `docs/impls/credential-sync.md`).
//!
//! Each record is one synchronizable generic-password item: service
//! [`SERVICE`], account = record id, data = the record's JSON. Apple encrypts
//! and syncs it end to end; deleting an item deletes it on every device.
//! Synchronizable items always live in the data protection keychain, so the
//! Mac gets no legacy-keychain authorization prompts.
//!
//! A build without a keychain access group (ad-hoc signed Mac, dev builds)
//! gets `errSecMissingEntitlement` and reports [`StoreError::Unavailable`].
//! Elsewhere (Windows, Android, Linux) every call reports `Unavailable`.

use crate::credential_sync::RecordStore;
#[cfg(not(target_vendor = "apple"))]
use crate::credential_sync::StoreError;

#[cfg_attr(not(target_vendor = "apple"), allow(dead_code))]
pub const SERVICE: &str = "com.klaragraff.lantern.sync";

/// Whether this platform has iCloud Keychain at all. Elsewhere the sync
/// worker is not started.
pub fn on_this_platform() -> bool {
    cfg!(target_vendor = "apple")
}

/// The store this build has, if any.
pub fn store() -> Box<dyn RecordStore + Send + Sync> {
    Box::new(Keychain)
}

pub struct Keychain;

#[cfg(target_vendor = "apple")]
mod apple {
    use super::{Keychain, SERVICE};
    use crate::credential_sync::{RecordStore, StoreError};
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::data::CFData;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::{CFString, CFStringRef};
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    use security_framework::passwords::{delete_generic_password_options, PasswordOptions};
    use security_framework_sys::access_control::kSecAttrAccessibleAfterFirstUnlock;
    use security_framework_sys::item::{
        kSecAttrAccount, kSecAttrService, kSecAttrSynchronizable, kSecClass,
        kSecClassGenericPassword, kSecUseDataProtectionKeychain, kSecValueData,
    };
    use security_framework_sys::keychain_item::{SecItemAdd, SecItemUpdate};

    extern "C" {
        static kSecAttrAccessible: CFStringRef;
    }

    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
    const ERR_SEC_MISSING_ENTITLEMENT: i32 = -34018;
    const ERR_SEC_NO_SUCH_KEYCHAIN: i32 = -25294;
    const ERR_SEC_NOT_AVAILABLE: i32 = -25291;
    const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;

    fn map(code: i32) -> StoreError {
        match code {
            ERR_SEC_MISSING_ENTITLEMENT | ERR_SEC_NO_SUCH_KEYCHAIN | ERR_SEC_NOT_AVAILABLE => {
                StoreError::Unavailable(format!("KEYCHAIN_UNAVAILABLE:{code}"))
            }
            ERR_SEC_INTERACTION_NOT_ALLOWED => {
                StoreError::Transient(format!("KEYCHAIN_LOCKED:{code}"))
            }
            code => StoreError::Other(format!("KEYCHAIN_ERROR:{code}")),
        }
    }

    fn key(name: CFStringRef) -> CFString {
        unsafe { CFString::wrap_under_get_rule(name) }
    }

    /// The one item `id` names: synchronizable, in the data protection
    /// keychain.
    fn item(id: &str) -> Vec<(CFString, CFType)> {
        unsafe {
            vec![
                (key(kSecClass), key(kSecClassGenericPassword).into_CFType()),
                (key(kSecAttrService), CFString::new(SERVICE).into_CFType()),
                (key(kSecAttrAccount), CFString::new(id).into_CFType()),
                (
                    key(kSecAttrSynchronizable),
                    CFBoolean::true_value().into_CFType(),
                ),
                (
                    key(kSecUseDataProtectionKeychain),
                    CFBoolean::true_value().into_CFType(),
                ),
            ]
        }
    }

    impl RecordStore for Keychain {
        fn name(&self) -> &'static str {
            "keychain"
        }

        fn list(&self) -> Result<Vec<(String, Vec<u8>)>, StoreError> {
            let mut options = ItemSearchOptions::new();
            options
                .class(ItemClass::generic_password())
                .service(SERVICE)
                .cloud_sync(Some(true))
                .load_attributes(true)
                .load_data(true)
                .limit(Limit::All);
            // Only macOS has legacy file keychains to skip; iOS has the data
            // protection keychain alone, and no such option.
            #[cfg(target_os = "macos")]
            options.ignore_legacy_keychains();
            let found = options.search();
            let results = match found {
                Ok(results) => results,
                Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => return Ok(Vec::new()),
                Err(error) => return Err(map(error.code())),
            };
            // An item whose data cannot be read is still reported, empty, so
            // the reconcile holds it rather than taking it for absent.
            Ok(results
                .iter()
                .filter_map(|result| {
                    let fields = result.simplify_dict()?;
                    let id = fields.get("acct")?.clone();
                    let data = fields
                        .get("v_Data")
                        .map(|data| data.clone().into_bytes())
                        .unwrap_or_default();
                    Some((id, data))
                })
                .collect())
        }

        /// Readable after the first unlock since boot, so the minute timer
        /// does not fail while the screen is locked.
        fn put(&self, id: &str, data: &[u8]) -> Result<(), StoreError> {
            let query = CFDictionary::from_CFType_pairs(&item(id));
            let update = unsafe {
                vec![
                    (key(kSecValueData), CFData::from_buffer(data).into_CFType()),
                    (
                        key(kSecAttrAccessible),
                        key(kSecAttrAccessibleAfterFirstUnlock).into_CFType(),
                    ),
                ]
            };
            let changes = CFDictionary::from_CFType_pairs(&update);
            let status = unsafe {
                SecItemUpdate(query.as_concrete_TypeRef(), changes.as_concrete_TypeRef())
            };
            let status = if status == ERR_SEC_ITEM_NOT_FOUND {
                let mut all = item(id);
                all.extend(update);
                let attributes = CFDictionary::from_CFType_pairs(&all);
                unsafe { SecItemAdd(attributes.as_concrete_TypeRef(), std::ptr::null_mut()) }
            } else {
                status
            };
            match status {
                0 => Ok(()),
                code => Err(map(code)),
            }
        }

        fn delete(&self, id: &str) -> Result<(), StoreError> {
            let mut options = PasswordOptions::new_generic_password(SERVICE, id);
            options.set_access_synchronized(Some(true));
            options.use_protected_keychain();
            match delete_generic_password_options(options) {
                Ok(()) => Ok(()),
                Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
                Err(error) => Err(map(error.code())),
            }
        }
    }
}

#[cfg(not(target_vendor = "apple"))]
impl RecordStore for Keychain {
    fn name(&self) -> &'static str {
        "keychain"
    }

    fn list(&self) -> Result<Vec<(String, Vec<u8>)>, StoreError> {
        Err(StoreError::Unavailable(
            "KEYCHAIN_NOT_ON_PLATFORM".to_string(),
        ))
    }

    fn put(&self, _id: &str, _data: &[u8]) -> Result<(), StoreError> {
        Err(StoreError::Unavailable(
            "KEYCHAIN_NOT_ON_PLATFORM".to_string(),
        ))
    }

    fn delete(&self, _id: &str) -> Result<(), StoreError> {
        Err(StoreError::Unavailable(
            "KEYCHAIN_NOT_ON_PLATFORM".to_string(),
        ))
    }
}
