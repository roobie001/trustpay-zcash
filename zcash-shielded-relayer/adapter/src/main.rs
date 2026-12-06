#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::num::NonZeroU32;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use clap::{Parser, Subcommand};
use orchard::note_encryption::{IronwoodDomain, OrchardDomain};
use pepper_sync::keys::KeyId;
use pepper_sync::wallet::{
    KeyIdInterface, NoteInterface, OrchardNote, OutgoingNoteInterface, OutputInterface, SaplingNote,
    TransactionRecord,
};
use sapling_crypto::note_encryption::SaplingDomain;
use tokio::io::{AsyncBufReadExt, BufReader};
use zcash_address::ZcashAddress;
use zcash_note_encryption::batch::try_note_decryption;
use zcash_primitives::transaction::{Transaction, TxId, components::sapling::zip212_enforcement};
use zcash_protocol::consensus::{BlockHeight, BranchId, Parameters};
use zcash_protocol::memo::{Memo, MemoBytes};
use zcash_protocol::value::Zatoshis;
use zingolib::config::{ChainType, ClientConfig, DEFAULT_WALLET_NAME, IndexerChoice, WalletConfig};
use zingolib::data::receivers::{Receiver, transaction_request_from_receivers};
use zingolib::lightclient::LightClient;
use zingolib::netutils::{GrpcIndexer, Indexer};
use zingolib::perspective::sync_progress::SyncProgress;
use zingolib::wallet::keys::unified::ReceiverSelection;
use zingolib::wallet::summary::data::Scope as SummaryScope;
use zingolib::{PerformanceLevel, SyncConfig, TransparentAddressDiscovery};

#[derive(Parser)]
#[command(name = "trustpay-zingo-adapter")]
struct Cli {
    #[arg(long, default_value = "testnet")]
    chain: String,
    #[arg(long)]
    data_dir: PathBuf,
    #[arg(long)]
    server: Option<String>,
    #[command(subcommand)]
    command: AdapterCommand,
}

#[derive(Subcommand)]
enum AdapterCommand {
    /// Emit structured JSON wallet state (balances, UAs, transactions + per-note recipient address index, sync status)
    WalletState,
    /// Derive a unique Orchard-only unified address (idempotently up to target_index if provided) and persist wallet
    DeriveAddress {
        #[arg(long)]
        target_index: Option<u32>,
    },
    /// Fetch and trial-decrypt a single txid directly from lightwalletd without waiting for full chain sync
    VerifyTxid {
        #[arg(long)]
        txid: String,
    },
    /// Persistent line-delimited JSON-RPC daemon keeping one LightClient open with bounded memory
    Daemon,
}

fn opt_u64_to_json(v: Option<Zatoshis>) -> json::JsonValue {
    match v {
        Some(z) => json::JsonValue::from(z.into_u64()),
        None => json::JsonValue::Null,
    }
}

fn memo_to_option(memo: &Memo) -> Option<String> {
    if let Memo::Text(text) = memo {
        Some(text.to_string())
    } else {
        None
    }
}

fn spend_status_string<O: OutputInterface>(
    output: &O,
    pending_spends: &HashMap<pepper_sync::wallet::OutputId, TxId>,
) -> &'static str {
    if output.spending_transaction().is_some() {
        "spent"
    } else if pending_spends.contains_key(&output.output_id()) {
        "pending_spend"
    } else {
        "unspent"
    }
}

fn encode_orchard_recipient(
    wallet: &zingolib::wallet::LightWallet,
    chain: ChainType,
    addr: &orchard::Address,
) -> (Option<u32>, Option<String>, Option<u32>, Option<String>) {
    if let Some((uid, ua)) = wallet.is_orchard_address_in_unified_addresses(addr) {
        return (
            Some(uid.address_index),
            Some(ua.encode(&chain)),
            Some(u32::from(uid.account_id)),
            Some("unified".to_string()),
        );
    }
    if let Some((account_id, scope, diversifier_index)) =
        wallet.is_orchard_address_derived_from_fvks(addr)
    {
        let div_u32 = u32::try_from(diversifier_index).ok();
        let ua_addr = div_u32.and_then(|idx| {
            wallet
                .unified_addresses()
                .get(&zingolib::wallet::keys::unified::UnifiedAddressId {
                    account_id,
                    address_index: idx,
                })
                .map(|ua| ua.encode(&chain))
        });
        let scope_label = match scope {
            zip32::Scope::External => "external_fvk",
            zip32::Scope::Internal => "internal_fvk",
        };
        return (
            div_u32,
            ua_addr,
            Some(u32::from(account_id)),
            Some(scope_label.to_string()),
        );
    }
    (None, None, None, None)
}

fn encode_sapling_recipient(
    wallet: &zingolib::wallet::LightWallet,
    chain: ChainType,
    addr: &sapling_crypto::PaymentAddress,
) -> (Option<u32>, Option<String>, Option<u32>) {
    if let Some((uid, ua)) = wallet.is_sapling_address_in_unified_addresses(addr) {
        return (
            Some(uid.address_index),
            Some(ua.encode(&chain)),
            Some(u32::from(uid.account_id)),
        );
    }
    (None, None, None)
}

fn build_note_json<N>(
    pool: &str,
    note: &N,
    recipient_info: (Option<u32>, Option<String>, Option<u32>),
    pending_spends: &HashMap<pepper_sync::wallet::OutputId, TxId>,
) -> json::JsonValue
where
    N: NoteInterface<KeyId = KeyId> + OutputInterface<KeyId = KeyId>,
{
    let (addr_index, encoded_addr, resolved_acc) = recipient_info;
    let scope = SummaryScope::from(note.key_id().scope).to_string();
    json::object! {
        "pool" => pool,
        "output_index" => note.output_id().output_index(),
        "value" => note.value(),
        "account_id" => resolved_acc.unwrap_or_else(|| u32::from(note.key_id().account_id)),
        "scope" => scope,
        "address_index" => match addr_index {
            Some(i) => json::JsonValue::from(i),
            None => json::JsonValue::Null,
        },
        "recipient_address" => match encoded_addr {
            Some(a) => json::JsonValue::String(a),
            None => json::JsonValue::Null,
        },
        "memo" => match memo_to_option(note.memo()) {
            Some(m) => json::JsonValue::String(m),
            None => json::JsonValue::Null,
        },
        "spend_status" => spend_status_string(note, pending_spends),
        "spending_transaction" => match note.spending_transaction() {
            Some(txid) => json::JsonValue::String(txid.to_string()),
            None => json::JsonValue::Null,
        },
    }
}

fn resolve_server_uri(chain: &ChainType, server: Option<&str>) -> Result<Option<http::Uri>, String> {
    let Some(trimmed) = server.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let uri = zingolib::config::construct_indexer_uri(trimmed.to_string())
        .map_err(|e| format!("invalid server uri: {e}"))?;
    IndexerChoice::Named(uri)
        .resolve(chain)
        .map_err(|e| format!("indexer resolve failed: {e}"))
}

async fn apply_low_memory_sync_settings(lightclient: &LightClient) {
    let mut wallet = lightclient.wallet().write().await;
    wallet.wallet_settings.sync_config = SyncConfig {
        transparent_address_discovery: TransparentAddressDiscovery::default(),
        performance_level: PerformanceLevel::Low,
        shutdown_on_completion: true,
    };
    if wallet.wallet_settings.min_confirmations.get() == 0 {
        wallet.wallet_settings.min_confirmations = NonZeroU32::try_from(1).unwrap();
    }
}

async fn open_existing_client(cli: &Cli) -> Result<LightClient, String> {
    let chain =
        ChainType::try_from(cli.chain.as_str()).map_err(|e| format!("invalid chain: {e}"))?;
    let wallet_path = cli.data_dir.join(DEFAULT_WALLET_NAME);
    if !wallet_path.exists() {
        return Err(format!("wallet file not found at {}", wallet_path.display()));
    }
    let builder = ClientConfig::builder();
    let mut builder = builder
        .set_chain_type(chain)
        .set_wallet_dir(cli.data_dir.clone())
        .set_wallet_config(WalletConfig::Read);
    if let Some(u) = resolve_server_uri(&chain, cli.server.as_deref())? {
        builder = builder.set_indexer_uri(u);
    }
    let config = builder
        .build()
        .map_err(|e| format!("config build failed: {e}"))?;

    let lightclient = LightClient::new(config, false)
        .await
        .map_err(|e| format!("failed opening lightclient: {e}"))?;

    apply_low_memory_sync_settings(&lightclient).await;
    Ok(lightclient)
}

async fn build_wallet_state_json(
    lightclient: &LightClient,
    chain: ChainType,
    chain_label: &str,
) -> Result<json::JsonValue, String> {
    let sync_status_val = match lightclient.sync_status().await {
        Ok(status) => json::JsonValue::from(SyncProgress::from(status)),
        Err(_) => json::JsonValue::Null,
    };

    let balance = lightclient
        .account_balance(zip32::AccountId::ZERO)
        .await
        .map_err(|e| format!("account_balance failed: {e}"))?;

    let balance_json = json::object! {
        "confirmed_ironwood_balance" => opt_u64_to_json(balance.confirmed_ironwood_balance),
        "unconfirmed_ironwood_balance" => opt_u64_to_json(balance.unconfirmed_ironwood_balance),
        "total_ironwood_balance" => opt_u64_to_json(balance.total_ironwood_balance),
        "confirmed_orchard_balance" => opt_u64_to_json(balance.confirmed_orchard_balance),
        "unconfirmed_orchard_balance" => opt_u64_to_json(balance.unconfirmed_orchard_balance),
        "total_orchard_balance" => opt_u64_to_json(balance.total_orchard_balance),
        "confirmed_sapling_balance" => opt_u64_to_json(balance.confirmed_sapling_balance),
        "unconfirmed_sapling_balance" => opt_u64_to_json(balance.unconfirmed_sapling_balance),
        "total_sapling_balance" => opt_u64_to_json(balance.total_sapling_balance),
        "confirmed_transparent_balance" => opt_u64_to_json(balance.confirmed_transparent_balance),
        "unconfirmed_transparent_balance" => opt_u64_to_json(balance.unconfirmed_transparent_balance),
        "total_transparent_balance" => opt_u64_to_json(balance.total_transparent_balance),
    };

    let wallet = lightclient.wallet().read().await;
    let chain_height_u32 = wallet
        .sync_state
        .last_known_chain_height()
        .map(u32::from);

    let pending_spends = pepper_sync::pending_spends(&wallet.wallet_transactions);
    let mut tx_records: Vec<(&TxId, &TransactionRecord)> =
        wallet.wallet_transactions.iter().collect();
    tx_records.sort_by_key(|(txid, rec)| (u32::from(rec.status().get_height()), txid.to_string()));

    let mut tx_array = Vec::with_capacity(tx_records.len());
    for (txid, rec) in tx_records {
        let status = rec.status();
        let block_height = u32::from(status.get_height());
        let confirmations: u32 = match (status.is_confirmed(), chain_height_u32) {
            (true, Some(tip)) if tip >= block_height => tip - block_height + 1,
            (true, _) => 1,
            (false, _) => 0,
        };

        let mut incoming_notes = Vec::new();
        for n in rec.orchard_notes() {
            let (idx, addr, acc, _) =
                encode_orchard_recipient(&wallet, chain, &n.note().recipient());
            incoming_notes.push(build_note_json("orchard", n, (idx, addr, acc), &pending_spends));
        }
        for n in rec.ironwood_notes() {
            let (idx, addr, acc, _) =
                encode_orchard_recipient(&wallet, chain, &n.note().recipient());
            incoming_notes.push(build_note_json(
                "ironwood",
                n,
                (idx, addr, acc),
                &pending_spends,
            ));
        }
        for n in rec.sapling_notes() {
            let (idx, addr, acc) =
                encode_sapling_recipient(&wallet, chain, &n.note().recipient());
            incoming_notes.push(build_note_json("sapling", n, (idx, addr, acc), &pending_spends));
        }

        let mut incoming_coins = Vec::new();
        for c in rec.transparent_coins() {
            incoming_coins.push(json::object! {
                "pool" => "transparent",
                "output_index" => c.output_id().output_index(),
                "value" => c.value(),
                "account_id" => u32::from(c.key_id().account_id()),
                "scope" => c.key_id().scope().to_string(),
                "address_index" => c.key_id().address_index().index(),
                "recipient_address" => c.address().to_string(),
                "spend_status" => spend_status_string(c, &pending_spends),
            });
        }

        let mut outgoing_notes = Vec::new();
        for on in rec.outgoing_ironwood_notes() {
            outgoing_notes.push(json::object! {
                "pool" => "ironwood",
                "output_index" => on.output_id().output_index(),
                "value" => on.value(),
                "recipient" => match on.encoded_recipient(&chain) {
                    Ok(r) => json::JsonValue::String(r),
                    Err(_) => json::JsonValue::Null,
                },
                "memo" => match memo_to_option(on.memo()) {
                    Some(m) => json::JsonValue::String(m),
                    None => json::JsonValue::Null,
                },
            });
        }
        for on in rec.outgoing_orchard_notes() {
            outgoing_notes.push(json::object! {
                "pool" => "orchard",
                "output_index" => on.output_id().output_index(),
                "value" => on.value(),
                "recipient" => match on.encoded_recipient(&chain) {
                    Ok(r) => json::JsonValue::String(r),
                    Err(_) => json::JsonValue::Null,
                },
                "memo" => match memo_to_option(on.memo()) {
                    Some(m) => json::JsonValue::String(m),
                    None => json::JsonValue::Null,
                },
            });
        }
        for on in rec.outgoing_sapling_notes() {
            outgoing_notes.push(json::object! {
                "pool" => "sapling",
                "output_index" => on.output_id().output_index(),
                "value" => on.value(),
                "recipient" => match on.encoded_recipient(&chain) {
                    Ok(r) => json::JsonValue::String(r),
                    Err(_) => json::JsonValue::Null,
                },
                "memo" => match memo_to_option(on.memo()) {
                    Some(m) => json::JsonValue::String(m),
                    None => json::JsonValue::Null,
                },
            });
        }

        let wallet_spent_this_tx = pending_spends.values().any(|stx| stx == txid)
            || wallet.wallet_transactions.values().any(|prev_tx| {
                prev_tx
                    .orchard_notes()
                    .iter()
                    .any(|n| n.spending_transaction() == Some(*txid))
                    || prev_tx
                        .ironwood_notes()
                        .iter()
                        .any(|n| n.spending_transaction() == Some(*txid))
                    || prev_tx
                        .sapling_notes()
                        .iter()
                        .any(|n| n.spending_transaction() == Some(*txid))
                    || prev_tx
                        .transparent_coins()
                        .iter()
                        .any(|c| c.spending_transaction() == Some(*txid))
            });

        let mut outgoing_coins = Vec::new();
        if wallet_spent_this_tx {
            if let Some(bundle) = rec.transaction().transparent_bundle() {
                for (output_index, transparent_output) in bundle.vout.iter().enumerate() {
                    if let Some(address) = transparent_output.recipient_address() {
                        let encoded_recipient =
                            zingolib::transparent::encode_address(&chain, address);
                        let is_internal_transparent =
                            rec.transparent_coins().iter().any(|c| {
                                c.output_id().output_index() == output_index as u32
                                    && c.key_id().scope()
                                        != pepper_sync::keys::transparent::TransparentScope::External
                            });
                        if !is_internal_transparent {
                            outgoing_coins.push(json::object! {
                                "pool" => "transparent",
                                "output_index" => output_index as u32,
                                "value" => transparent_output.value().into_u64(),
                                "recipient" => encoded_recipient,
                            });
                        }
                    }
                }
            }
        }

        tx_array.push(json::object! {
            "txid" => txid.to_string(),
            "status" => status.to_string(),
            "confirmed" => status.is_confirmed(),
            "blockHeight" => block_height,
            "confirmations" => confirmations,
            "datetime" => rec.datetime(),
            "incomingNotes" => incoming_notes,
            "incomingCoins" => incoming_coins,
            "outgoingNotes" => outgoing_notes,
            "outgoingCoins" => outgoing_coins,
        });
    }

    let mut unified_addrs = Vec::new();
    let ordered_addrs: BTreeMap<_, _> = wallet.unified_addresses().iter().collect();
    for (id, ua) in ordered_addrs {
        unified_addrs.push(json::object! {
            "accountId" => u32::from(id.account_id),
            "addressIndex" => id.address_index,
            "hasOrchard" => ua.has_orchard(),
            "hasSapling" => ua.has_sapling(),
            "hasTransparent" => ua.has_transparent(),
            "encodedAddress" => ua.encode(&chain),
        });
    }

    Ok(json::object! {
        "ok" => true,
        "adapterVersion" => 2,
        "chain" => chain_label,
        "lastKnownChainHeight" => match chain_height_u32 {
            Some(h) => json::JsonValue::from(h),
            None => json::JsonValue::Null,
        },
        "balance" => balance_json,
        "unifiedAddresses" => unified_addrs,
        "transactions" => tx_array,
        "syncStatus" => sync_status_val,
    })
}

async fn derive_address_json(
    lightclient: &mut LightClient,
    chain: ChainType,
    target_index: Option<u32>,
) -> Result<json::JsonValue, String> {
    let result = {
        let mut wallet = lightclient.wallet().write().await;
        if let Some(target) = target_index {
            let mut existing_max = wallet
                .unified_addresses()
                .keys()
                .filter(|id| id.account_id == zip32::AccountId::ZERO)
                .map(|id| id.address_index)
                .max();
            while existing_max.is_none_or(|m| m < target) {
                let (uid, _) = wallet
                    .generate_unified_address(
                        ReceiverSelection {
                            orchard: true,
                            sapling: false,
                        },
                        zip32::AccountId::ZERO,
                    )
                    .map_err(|e| format!("generate_unified_address failed: {e}"))?;
                existing_max = Some(uid.address_index);
            }
            let id = zingolib::wallet::keys::unified::UnifiedAddressId {
                account_id: zip32::AccountId::ZERO,
                address_index: target,
            };
            let ua = wallet
                .unified_addresses()
                .get(&id)
                .cloned()
                .ok_or_else(|| format!("target address index {target} missing after derivation"))?;
            (id, ua)
        } else {
            wallet
                .generate_unified_address(
                    ReceiverSelection {
                        orchard: true,
                        sapling: false,
                    },
                    zip32::AccountId::ZERO,
                )
                .map_err(|e| format!("generate_unified_address failed: {e}"))?
        }
    };

    lightclient
        .flush()
        .await
        .map_err(|e| format!("save failed: {e}"))?;

    let (id, ua) = result;
    let encoded = ua.encode(&chain);
    Ok(json::object! {
        "ok" => true,
        "accountId" => u32::from(id.account_id),
        "addressIndex" => id.address_index,
        "hasOrchard" => ua.has_orchard(),
        "hasSapling" => ua.has_sapling(),
        "hasTransparent" => ua.has_transparent(),
        "kind" => "orchard_unified",
        "scope" => "external",
        "address" => encoded.as_str(),
        "encodedAddress" => encoded.as_str(),
    })
}

fn parse_display_txid(txid_hex: &str) -> Result<(String, TxId), String> {
    let clean = txid_hex.trim().to_lowercase();
    if clean.len() != 64 || !clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("txid must be a 64-character hex string".to_string());
    }
    let decoded = hex::decode(&clean).map_err(|e| format!("invalid txid hex: {e}"))?;
    let mut wire = [0u8; 32];
    for (i, b) in decoded.iter().rev().enumerate() {
        wire[i] = *b;
    }
    Ok((clean, TxId::from_bytes(wire)))
}

async fn verify_txid_json(
    lightclient: &LightClient,
    chain: ChainType,
    server: Option<&str>,
    txid_hex: &str,
) -> Result<json::JsonValue, String> {
    let (clean_txid, target_txid) = parse_display_txid(txid_hex)?;
    let uri = resolve_server_uri(&chain, server)?
        .ok_or_else(|| "lightwalletd server URL is required for verify-txid".to_string())?;

    let mut indexer = GrpcIndexer::new(uri)
        .await
        .map_err(|e| format!("indexer connect failed: {e}"))?;

    let tip_height = indexer
        .get_lightd_info(Duration::from_secs(12))
        .await
        .ok()
        .and_then(|info| u32::try_from(info.block_height).ok());

    let raw_tx = match indexer
        .get_transaction(
            zl_netutils::request::tx_filter(target_txid.as_ref().to_vec()),
            Duration::from_secs(15),
        )
        .await
    {
        Ok(tx) => tx,
        Err(status) if status.code() == zingolib::netutils::Status::not_found("").code() => {
            return Ok(json::object! {
                "ok" => true,
                "found" => false,
                "txid" => clean_txid,
                "chainTipHeight" => match tip_height {
                    Some(h) => json::JsonValue::from(h),
                    None => json::JsonValue::Null,
                },
            });
        }
        Err(status) => {
            return Err(format!("lightwalletd GetTransaction failed: {status}"));
        }
    };

    let mined_height = if raw_tx.height > 0 {
        u32::try_from(raw_tx.height).ok()
    } else {
        None
    };
    let effective_height_u32 = mined_height.or(tip_height).unwrap_or(1).max(1);
    let effective_block_height = BlockHeight::from_u32(effective_height_u32);
    let branch_id = BranchId::for_height(&chain, effective_block_height);
    let tx = Transaction::read(&raw_tx.data[..], branch_id)
        .map_err(|e| format!("failed parsing raw transaction: {e}"))?;

    if tx.txid() != target_txid {
        return Err(format!(
            "lightwalletd returned mismatched txid {}",
            tx.txid()
        ));
    }

    let confirmations: u32 = match (mined_height, tip_height) {
        (Some(h), Some(tip)) if tip >= h => tip - h + 1,
        (Some(_), _) => 1,
        (None, _) => 0,
    };
    let confirmed = mined_height.is_some();
    let status_str = if confirmed { "confirmed" } else { "mempool" };

    let wallet = lightclient.wallet().read().await;
    let mut orchard_ivks = Vec::new();
    let mut sapling_ivks = Vec::new();

    for unified_key in wallet.unified_key_store.values() {
        if let Ok(fvk) = orchard::keys::FullViewingKey::try_from(unified_key) {
            let ivk = fvk.to_ivk(zip32::Scope::External);
            orchard_ivks.push(orchard::keys::PreparedIncomingViewingKey::new(&ivk));
        }
        if let Ok(dfvk) = sapling_crypto::zip32::DiversifiableFullViewingKey::try_from(unified_key)
        {
            let ivk = dfvk.to_ivk(zip32::Scope::External);
            sapling_ivks.push(sapling_crypto::note_encryption::PreparedIncomingViewingKey::new(&ivk));
        }
    }

    let mut incoming_notes = Vec::new();

    if let Some(bundle) = tx.orchard_bundle() {
        let outputs: Vec<_> = bundle
            .actions()
            .iter()
            .map(|action| (OrchardDomain::for_action(action), action.clone()))
            .collect();
        if !orchard_ivks.is_empty() && !outputs.is_empty() {
            for (output_index, decrypted) in try_note_decryption(&orchard_ivks, &outputs)
                .into_iter()
                .enumerate()
            {
                if let Some(((note, recipient, memo_bytes), _key_idx)) = decrypted {
                    let (idx, addr, acc, _) = encode_orchard_recipient(&wallet, chain, &recipient);
                    let memo_text = Memo::from_bytes(memo_bytes.as_ref())
                        .ok()
                        .and_then(|m| memo_to_option(&m));
                    incoming_notes.push(json::object! {
                        "pool" => "orchard",
                        "output_index" => output_index as u32,
                        "value" => note.value().inner(),
                        "account_id" => acc.unwrap_or(0),
                        "scope" => "external",
                        "address_index" => match idx {
                            Some(i) => json::JsonValue::from(i),
                            None => json::JsonValue::Null,
                        },
                        "recipient_address" => match addr {
                            Some(a) => json::JsonValue::String(a),
                            None => json::JsonValue::Null,
                        },
                        "memo" => match memo_text {
                            Some(m) => json::JsonValue::String(m),
                            None => json::JsonValue::Null,
                        },
                    });
                }
            }
        }
    }

    if let Some(bundle) = tx.ironwood_bundle() {
        let outputs: Vec<_> = bundle
            .actions()
            .iter()
            .map(|action| (IronwoodDomain::for_action(action), action.clone()))
            .collect();
        if !orchard_ivks.is_empty() && !outputs.is_empty() {
            for (output_index, decrypted) in try_note_decryption(&orchard_ivks, &outputs)
                .into_iter()
                .enumerate()
            {
                if let Some(((note, recipient, memo_bytes), _key_idx)) = decrypted {
                    let (idx, addr, acc, _) = encode_orchard_recipient(&wallet, chain, &recipient);
                    let memo_text = Memo::from_bytes(memo_bytes.as_ref())
                        .ok()
                        .and_then(|m| memo_to_option(&m));
                    incoming_notes.push(json::object! {
                        "pool" => "ironwood",
                        "output_index" => output_index as u32,
                        "value" => note.value().inner(),
                        "account_id" => acc.unwrap_or(0),
                        "scope" => "external",
                        "address_index" => match idx {
                            Some(i) => json::JsonValue::from(i),
                            None => json::JsonValue::Null,
                        },
                        "recipient_address" => match addr {
                            Some(a) => json::JsonValue::String(a),
                            None => json::JsonValue::Null,
                        },
                        "memo" => match memo_text {
                            Some(m) => json::JsonValue::String(m),
                            None => json::JsonValue::Null,
                        },
                    });
                }
            }
        }
    }

    if let Some(bundle) = tx.sapling_bundle() {
        let zip212 = zip212_enforcement(&chain, effective_block_height);
        let outputs: Vec<_> = bundle
            .shielded_outputs()
            .iter()
            .map(|output| (SaplingDomain::new(zip212), output.clone()))
            .collect();
        if !sapling_ivks.is_empty() && !outputs.is_empty() {
            for (output_index, decrypted) in try_note_decryption(&sapling_ivks, &outputs)
                .into_iter()
                .enumerate()
            {
                if let Some(((note, recipient, memo_bytes), _key_idx)) = decrypted {
                    let (idx, addr, acc) = encode_sapling_recipient(&wallet, chain, &recipient);
                    let memo_text = Memo::from_bytes(memo_bytes.as_ref())
                        .ok()
                        .and_then(|m| memo_to_option(&m));
                    incoming_notes.push(json::object! {
                        "pool" => "sapling",
                        "output_index" => output_index as u32,
                        "value" => note.value().inner(),
                        "account_id" => acc.unwrap_or(0),
                        "scope" => "external",
                        "address_index" => match idx {
                            Some(i) => json::JsonValue::from(i),
                            None => json::JsonValue::Null,
                        },
                        "recipient_address" => match addr {
                            Some(a) => json::JsonValue::String(a),
                            None => json::JsonValue::Null,
                        },
                        "memo" => match memo_text {
                            Some(m) => json::JsonValue::String(m),
                            None => json::JsonValue::Null,
                        },
                    });
                }
            }
        }
    }

    let mut incoming_coins = Vec::new();
    if let Some(bundle) = tx.transparent_bundle() {
        for (output_index, t_out) in bundle.vout.iter().enumerate() {
            if let Some(addr) = t_out.recipient_address() {
                if let Some(tid) = wallet.is_transparent_wallet_address(&addr) {
                    let encoded = zingolib::transparent::encode_address(&chain, addr);
                    incoming_coins.push(json::object! {
                        "pool" => "transparent",
                        "output_index" => output_index as u32,
                        "value" => t_out.value().into_u64(),
                        "account_id" => u32::from(tid.account_id()),
                        "scope" => tid.scope().to_string(),
                        "address_index" => tid.address_index().index(),
                        "recipient_address" => encoded,
                    });
                }
            }
        }
    }

    Ok(json::object! {
        "ok" => true,
        "found" => true,
        "txid" => clean_txid,
        "status" => status_str,
        "confirmed" => confirmed,
        "blockHeight" => match mined_height {
            Some(h) => json::JsonValue::from(h),
            None => json::JsonValue::Null,
        },
        "chainTipHeight" => match tip_height {
            Some(h) => json::JsonValue::from(h),
            None => json::JsonValue::Null,
        },
        "confirmations" => confirmations,
        "incomingNotes" => incoming_notes,
        "incomingCoins" => incoming_coins,
    })
}

async fn ensure_online_server(
    lightclient: &mut LightClient,
    chain: &ChainType,
    server: Option<&str>,
    connected_server: &mut Option<String>,
) -> Result<(), String> {
    let normalized = server.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    if normalized.is_some() && *connected_server == normalized {
        return Ok(());
    }
    if let Some(uri) = resolve_server_uri(chain, normalized.as_deref())? {
        lightclient
            .set_indexer_uri(uri)
            .await
            .map_err(|e| format!("set_indexer_uri failed: {e}"))?;
        *connected_server = normalized;
    } else if connected_server.is_none() {
        lightclient
            .go_online()
            .await
            .map_err(|e| format!("go_online failed: {e}"))?;
        *connected_server = Some("default".to_string());
    }
    Ok(())
}

async fn handle_daemon_request(
    lightclient: &mut LightClient,
    chain: ChainType,
    chain_label: &str,
    default_server: Option<&str>,
    connected_server: &mut Option<String>,
    req: &json::JsonValue,
) -> (Result<json::JsonValue, String>, bool) {
    let cmd = req["cmd"].as_str().unwrap_or("").trim();
    let req_server = req["server"].as_str().or(default_server);

    match cmd {
        "ping" => (Ok(json::object! { "ok" => true, "pong" => true }), false),
        "wallet_state" => (
            build_wallet_state_json(lightclient, chain, chain_label).await,
            false,
        ),
        "derive_address" => {
            let target_index = req["target_index"].as_u32();
            (
                derive_address_json(lightclient, chain, target_index).await,
                false,
            )
        }
        "verify_txid" => {
            let Some(txid) = req["txid"].as_str() else {
                return (Err("missing txid field".to_string()), false);
            };
            (
                verify_txid_json(lightclient, chain, req_server, txid).await,
                false,
            )
        }
        "sync" => {
            if let Err(e) =
                ensure_online_server(lightclient, &chain, req_server, connected_server).await
            {
                return (Err(e), false);
            }
            apply_low_memory_sync_settings(lightclient).await;
            let sync_res = match lightclient.sync_to_tip_and_await().await {
                Ok(r) => r,
                Err(e) => {
                    *connected_server = None;
                    return (Err(format!("sync failed: {e}")), false);
                }
            };
            if lightclient.is_save_required().await {
                if let Err(e) = lightclient.flush().await {
                    return (Err(format!("flush failed after sync: {e}")), false);
                }
            }
            match build_wallet_state_json(lightclient, chain, chain_label).await {
                Ok(mut state_obj) => {
                    let _ = state_obj.insert("blocksScanned", sync_res.blocks_scanned);
                    let _ = state_obj.insert("syncEndHeight", u32::from(sync_res.sync_end_height));
                    let _ = state_obj.insert(
                        "nullifierRetrievalPending",
                        sync_res.nullifier_retrieval_pending,
                    );
                    (Ok(state_obj), false)
                }
                Err(e) => (Err(e), false),
            }
        }
        "rescan" => {
            if let Err(e) =
                ensure_online_server(lightclient, &chain, req_server, connected_server).await
            {
                return (Err(e), false);
            }
            apply_low_memory_sync_settings(lightclient).await;
            if let Err(e) = lightclient.rescan().await {
                *connected_server = None;
                return (Err(format!("rescan start failed: {e}")), false);
            }
            if let Err(e) = lightclient.await_sync().await {
                *connected_server = None;
                return (Err(format!("rescan sync failed: {e}")), false);
            }
            if lightclient.is_save_required().await {
                if let Err(e) = lightclient.flush().await {
                    return (Err(format!("flush failed after rescan: {e}")), false);
                }
            }
            (
                build_wallet_state_json(lightclient, chain, chain_label).await,
                false,
            )
        }
        "quicksend" => {
            let Some(to_addr) = req["to"].as_str().map(str::trim) else {
                return (Err("missing recipient 'to' address".to_string()), false);
            };
            let Some(amount_zats) = req["amount"].as_u64() else {
                return (Err("missing integer 'amount' zatoshis".to_string()), false);
            };
            if let Err(e) =
                ensure_online_server(lightclient, &chain, req_server, connected_server).await
            {
                return (Err(e), false);
            }
            let recipient_address = match ZcashAddress::try_from_encoded(to_addr) {
                Ok(a) => a,
                Err(e) => return (Err(format!("invalid recipient address: {e}")), false),
            };
            let amount = match Zatoshis::from_u64(amount_zats) {
                Ok(z) => z,
                Err(_) => return (Err("amount out of range".to_string()), false),
            };
            let memo = match req["memo"].as_str().filter(|m| !m.trim().is_empty()) {
                Some(m) => match MemoBytes::from_bytes(m.as_bytes()) {
                    Ok(mb) => Some(mb),
                    Err(_) => return (Err("memo exceeds 512 bytes".to_string()), false),
                },
                None => None,
            };
            let tx_req = match transaction_request_from_receivers(vec![Receiver {
                recipient_address,
                amount,
                memo,
            }]) {
                Ok(r) => r,
                Err(e) => return (Err(format!("failed building send request: {e:?}")), false),
            };
            let txids = match lightclient
                .quick_send(tx_req, zip32::AccountId::ZERO, false)
                .await
            {
                Ok(t) => t,
                Err(e) => {
                    *connected_server = None;
                    return (Err(format!("quicksend failed: {e}")), false);
                }
            };
            if lightclient.is_save_required().await {
                if let Err(e) = lightclient.flush().await {
                    return (Err(format!("flush failed after quicksend: {e}")), false);
                }
            }
            let txid_strings: Vec<String> = txids.iter().map(ToString::to_string).collect();
            let primary = txid_strings.first().cloned().unwrap_or_default();
            (
                Ok(json::object! {
                    "ok" => true,
                    "txid" => primary,
                    "txids" => txid_strings,
                }),
                false,
            )
        }
        "quickshield" => {
            if let Err(e) =
                ensure_online_server(lightclient, &chain, req_server, connected_server).await
            {
                return (Err(e), false);
            }
            let txids = match lightclient.quick_shield(zip32::AccountId::ZERO).await {
                Ok(t) => t,
                Err(e) => {
                    *connected_server = None;
                    return (Err(format!("quickshield failed: {e}")), false);
                }
            };
            if lightclient.is_save_required().await {
                if let Err(e) = lightclient.flush().await {
                    return (Err(format!("flush failed after quickshield: {e}")), false);
                }
            }
            let txid_strings: Vec<String> = txids.iter().map(ToString::to_string).collect();
            let primary = txid_strings.first().cloned().unwrap_or_default();
            (
                Ok(json::object! {
                    "ok" => true,
                    "txid" => primary,
                    "txids" => txid_strings,
                }),
                false,
            )
        }
        "flush" => {
            if lightclient.is_save_required().await {
                if let Err(e) = lightclient.flush().await {
                    return (Err(format!("flush failed: {e}")), false);
                }
            }
            (Ok(json::object! { "ok" => true, "flushed" => true }), false)
        }
        "shutdown" => {
            lightclient.go_offline().await;
            if lightclient.is_save_required().await {
                let _ = lightclient.flush().await;
            }
            (Ok(json::object! { "ok" => true, "shutdown" => true }), true)
        }
        other => (
            Err(format!("unknown daemon command: {other}")),
            false,
        ),
    }
}

async fn run() -> Result<(), String> {
    zingolib::ensure_default_crypto_provider();
    let cli = Cli::parse();
    let mut lightclient = open_existing_client(&cli).await?;
    let chain = lightclient.chain_type();

    match cli.command {
        AdapterCommand::DeriveAddress { target_index } => {
            let out = derive_address_json(&mut lightclient, chain, target_index).await?;
            println!("{}", out.dump());
            Ok(())
        }
        AdapterCommand::WalletState => {
            let out = build_wallet_state_json(&lightclient, chain, cli.chain.as_str()).await?;
            println!("{}", out.dump());
            Ok(())
        }
        AdapterCommand::VerifyTxid { txid } => {
            let out =
                verify_txid_json(&lightclient, chain, cli.server.as_deref(), &txid).await?;
            println!("{}", out.dump());
            Ok(())
        }
        AdapterCommand::Daemon => {
            let mut reader = BufReader::new(tokio::io::stdin()).lines();
            let mut connected_server: Option<String> = None;
            loop {
                let next_line = tokio::select! {
                    res = reader.next_line() => res.map_err(|e| format!("stdin read failed: {e}"))?,
                    _ = tokio::signal::ctrl_c() => None,
                };
                let Some(line) = next_line else {
                    lightclient.go_offline().await;
                    if lightclient.is_save_required().await {
                        let _ = lightclient.flush().await;
                    }
                    break;
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let parsed = match json::parse(trimmed) {
                    Ok(v) => v,
                    Err(e) => {
                        let err_obj = json::object! {
                            "ok" => false,
                            "error" => format!("invalid json request: {e}"),
                        };
                        println!("{}", err_obj.dump());
                        let _ = std::io::stdout().flush();
                        continue;
                    }
                };
                let req_id = parsed["id"].clone();
                let (res, should_exit) = handle_daemon_request(
                    &mut lightclient,
                    chain,
                    cli.chain.as_str(),
                    cli.server.as_deref(),
                    &mut connected_server,
                    &parsed,
                )
                .await;

                let mut resp = match res {
                    Ok(obj) => obj,
                    Err(err_msg) => json::object! {
                        "ok" => false,
                        "error" => err_msg,
                    },
                };
                if !req_id.is_null() {
                    let _ = resp.insert("id", req_id);
                }
                println!("{}", resp.dump());
                let _ = std::io::stdout().flush();
                if should_exit {
                    break;
                }
            }
            Ok(())
        }
    }
}

#[tokio::main(worker_threads = 2)]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            let err_json = json::object! {
                "ok" => false,
                "error" => err,
            };
            eprintln!("{}", err_json.dump());
            ExitCode::FAILURE
        }
    }
}
