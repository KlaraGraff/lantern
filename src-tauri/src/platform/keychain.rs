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

use crate::credential_sync::{RecordStore, StoreError};

#[cfg_attr(not(target_vendor = "apple"), allow(dead_code))]
pub const SERVICE: &str = "com.klaragraff.lantern.sync";

/// The store this build has, if any.
pub fn store() -> Box<dyn RecordStore + Send + Sync> {
    Box::new(Keychain)
}

pub struct Keychain;

#[cfg(target_vendor = "apple")]
mod apple {
    use super::{Keychain, SERVICE};
    use crate::credential_sync::{RecordStore, StoreError};
    use security_framework::base::Error;
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    use security_framework::passwords::{
        delete_generic_password_options, set_generic_password_options, PasswordOptions,
    };

    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
    const ERR_SEC_MISSING_ENTITLEMENT: i32 = -34018;
    const ERR_SEC_NO_SUCH_KEYCHAIN: i32 = -25294;
    const ERR_SEC_NOT_AVAILABLE: i32 = -25291;

    fn map(error: Error) -> StoreError {
        match error.code() {
            ERR_SEC_MISSING_ENTITLEMENT | ERR_SEC_NO_SUCH_KEYCHAIN | ERR_SEC_NOT_AVAILABLE => {
                StoreError::Unavailable(format!("KEYCHAIN_UNAVAILABLE:{}", error.code()))
            }
            code => StoreError::Other(format!("KEYCHAIN_ERROR:{code}")),
        }
    }

    fn options(id: &str) -> PasswordOptions {
        let mut options = PasswordOptions::new_generic_password(SERVICE, id);
        options.set_access_synchronized(Some(true));
        options.use_protected_keychain();
        options
    }

    impl RecordStore for Keychain {
        fn name(&self) -> &'static str {
            "keychain"
        }

        fn list(&self) -> Result<Vec<(String, Vec<u8>)>, StoreError> {
            let found = ItemSearchOptions::new()
                .class(ItemClass::generic_password())
                .service(SERVICE)
                .cloud_sync(Some(true))
                .load_attributes(true)
                .load_data(true)
                .limit(Limit::All)
                .search();
            let results = match found {
                Ok(results) => results,
                Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => return Ok(Vec::new()),
                Err(error) => return Err(map(error)),
            };
            Ok(results
                .iter()
                .filter_map(|result| {
                    let fields = result.simplify_dict()?;
                    let id = fields.get("acct")?.clone();
                    let data = fields.get("v_Data")?.clone().into_bytes();
                    Some((id, data))
                })
                .collect())
        }

        fn put(&self, id: &str, data: &[u8]) -> Result<(), StoreError> {
            set_generic_password_options(data, options(id)).map_err(map)
        }

        fn delete(&self, id: &str) -> Result<(), StoreError> {
            match delete_generic_password_options(options(id)) {
                Ok(()) => Ok(()),
                Err(error) if error.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
                Err(error) => Err(map(error)),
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
