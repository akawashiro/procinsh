//! JSON representations of native RDMA observations.
//!
//! # Interface
//!
//! No named types or functions are exported.
//!
//! Installs serde implementations; no named items are exported.

use crate::ipc::rdma::*;
use crate::ipc::schema::ProcessId;
use std::net::IpAddr;

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::rdma::RdmaQpType")]
#[serde(tag = "kind", content = "code", rename_all = "snake_case")]
enum RdmaQpTypeJson {
    Smi,
    Gsi,
    Rc,
    Uc,
    Ud,
    RawIpv6,
    RawEthertype,
    RawPacket,
    XrcIni,
    XrcTgt,
    Driver,
    Unknown(u8),
}
impl serde::Serialize for RdmaQpType {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RdmaQpTypeJson::serialize(self, s)
    }
}
impl<'de> serde::Deserialize<'de> for RdmaQpType {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RdmaQpTypeJson::deserialize(d)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::rdma::RdmaQpState")]
#[serde(tag = "kind", content = "code", rename_all = "snake_case")]
enum RdmaQpStateJson {
    Reset,
    Init,
    Rtr,
    Rts,
    Sqd,
    Sqe,
    Err,
    Unknown(u8),
}
impl serde::Serialize for RdmaQpState {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RdmaQpStateJson::serialize(self, s)
    }
}
impl<'de> serde::Deserialize<'de> for RdmaQpState {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RdmaQpStateJson::deserialize(d)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::rdma::RdmaCmState")]
#[serde(tag = "kind", content = "code", rename_all = "snake_case")]
enum RdmaCmStateJson {
    Idle,
    AddrQuery,
    AddrResolved,
    RouteQuery,
    RouteResolved,
    Connect,
    Disconnect,
    AddrBound,
    Listen,
    DeviceRemoval,
    Destroying,
    Unknown(u8),
}
impl serde::Serialize for RdmaCmState {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RdmaCmStateJson::serialize(self, s)
    }
}
impl<'de> serde::Deserialize<'de> for RdmaCmState {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RdmaCmStateJson::deserialize(d)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::rdma::RdmaPortSpace")]
#[serde(tag = "kind", content = "code", rename_all = "snake_case")]
enum RdmaPortSpaceJson {
    Ipoib,
    Tcp,
    Udp,
    Ib,
    Unknown(u32),
}
impl serde::Serialize for RdmaPortSpace {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RdmaPortSpaceJson::serialize(self, s)
    }
}
impl<'de> serde::Deserialize<'de> for RdmaPortSpace {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RdmaPortSpaceJson::deserialize(d)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::rdma::RdmaAddress")]
#[serde(tag = "kind", rename_all = "snake_case")]
enum RdmaAddressJson {
    Inet {
        ip: IpAddr,
        port: u16,
    },
    /// `struct sockaddr_ib`; the 64-bit service ID is a hexadecimal string.
    Ib {
        gid: IbGid,
        #[serde(serialize_with = "hex", deserialize_with = "unhex")]
        service_id: u64,
        pkey: u16,
    },
    Unknown {
        family: u16,
    },
}
impl serde::Serialize for RdmaAddress {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RdmaAddressJson::serialize(self, s)
    }
}
impl<'de> serde::Deserialize<'de> for RdmaAddress {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RdmaAddressJson::deserialize(d)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::rdma::RdmaPortInfo")]
struct RdmaPortInfoJson {
    device: String,
    port: u32,
    /// `InfiniBand` or `Ethernet` (RoCE), as written by the kernel.
    link_layer: Option<String>,
    /// Logical port state, such as `ACTIVE`.
    state: Option<String>,
    lid: Option<u32>,
    gid: Option<IbGid>,
    rate: Option<String>,
}
impl serde::Serialize for RdmaPortInfo {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RdmaPortInfoJson::serialize(self, s)
    }
}
impl<'de> serde::Deserialize<'de> for RdmaPortInfo {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RdmaPortInfoJson::deserialize(d)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::rdma::RdmaEndpointOwner")]
#[serde(tag = "kind", rename_all = "snake_case")]
enum RdmaEndpointOwnerJson {
    Process {
        process_id: ProcessId,
    },
    /// Kernel consumer, such as `rpcrdma` or `ib_ipoib`.
    Kernel {
        name: String,
    },
    /// A PID absent from this snapshot, or no owner information.
    Unknown {
        pid: Option<u32>,
    },
}
impl serde::Serialize for RdmaEndpointOwner {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RdmaEndpointOwnerJson::serialize(self, s)
    }
}
impl<'de> serde::Deserialize<'de> for RdmaEndpointOwner {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RdmaEndpointOwnerJson::deserialize(d)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::rdma::RdmaEndpoint")]
struct RdmaEndpointJson {
    owner: RdmaEndpointOwner,
    device: String,
    /// Null until the QP is bound to a port.
    port: Option<u32>,
    qpn: u32,
    qp_type: RdmaQpType,
    state: RdmaQpState,
}
impl serde::Serialize for RdmaEndpoint {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RdmaEndpointJson::serialize(self, s)
    }
}
impl<'de> serde::Deserialize<'de> for RdmaEndpoint {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RdmaEndpointJson::deserialize(d)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::rdma::RdmaCmInfo")]
struct RdmaCmInfoJson {
    id: Option<u32>,
    /// The CM consumer, which can differ from the QP owner (for example
    /// `rpcrdma` uses QPs created by `rdma_cm`).
    owner: RdmaEndpointOwner,
    state: RdmaCmState,
    port_space: RdmaPortSpace,
    source: Option<RdmaAddress>,
    destination: Option<RdmaAddress>,
}
impl serde::Serialize for RdmaCmInfo {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RdmaCmInfoJson::serialize(self, s)
    }
}
impl<'de> serde::Deserialize<'de> for RdmaCmInfo {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RdmaCmInfoJson::deserialize(d)
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[allow(dead_code)]
#[serde(remote = "crate::ipc::rdma::RdmaRelation")]
struct RdmaRelationJson {
    id: String,
    endpoint: RdmaEndpoint,
    peer: Option<RdmaEndpoint>,
    /// Destination QPN of a connected QP; null for datagram types and before connection.
    remote_qpn: Option<u32>,
    cm: Option<RdmaCmInfo>,
    /// Remote port GID from an IB CM destination or the IPoIB neighbor of an IP destination.
    remote_gid: Option<IbGid>,
    /// Reverse DNS of an IP CM destination, filled after collection.
    remote_hostname: Option<String>,
    label: String,
}
impl serde::Serialize for RdmaRelation {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        RdmaRelationJson::serialize(self, s)
    }
}
impl<'de> serde::Deserialize<'de> for RdmaRelation {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        RdmaRelationJson::deserialize(d)
    }
}

impl serde::Serialize for IbGid {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(self)
    }
}
impl<'de> serde::Deserialize<'de> for IbGid {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let text = <String as serde::Deserialize>::deserialize(d)?;
        crate::ipc::rdma::parse_ib_gid(&text)
            .ok_or_else(|| serde::de::Error::custom("invalid IB GID"))
    }
}

fn hex<S: serde::Serializer>(value: &u64, s: S) -> Result<S::Ok, S::Error> {
    s.collect_str(&format_args!("0x{value:016x}"))
}

fn unhex<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let s = <String as serde::Deserialize>::deserialize(d)?;
    u64::from_str_radix(s.trim_start_matches("0x"), 16).map_err(serde::de::Error::custom)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_match_shared_json_contract() {
        use crate::ipc::rdma::{
            rdma_cm_state_from_code, rdma_port_space_from_code, rdma_qp_state_from_code,
            rdma_qp_type_from_code,
        };

        let cases: serde_json::Value = serde_json::from_str(include_str!(
            "../../privileged_helper/test_support/rdma-codes.json"
        ))
        .unwrap();
        for case in cases.as_array().unwrap() {
            let code = case["code"].as_u64().unwrap();
            let value = match case["group"].as_str().unwrap() {
                "qp_type" => {
                    let kind = rdma_qp_type_from_code(code as u8);
                    serde_json::to_value(kind).unwrap()
                }
                "qp_state" => {
                    let kind = rdma_qp_state_from_code(code as u8);
                    serde_json::to_value(kind).unwrap()
                }
                "cm_state" => {
                    let kind = rdma_cm_state_from_code(code as u8);
                    serde_json::to_value(kind).unwrap()
                }
                "port_space" => {
                    let kind = rdma_port_space_from_code(code as u32);
                    serde_json::to_value(kind).unwrap()
                }
                group => panic!("unknown group {group}"),
            };
            assert_eq!(value, case["value"], "{case}");
        }
    }

    #[test]
    fn gids_serialize_as_canonical_strings() {
        use crate::ipc::rdma::parse_ib_gid;

        let gid = parse_ib_gid("fe80:0000:0000:0000:0002:c903:0028:45c7").unwrap();
        assert_eq!(
            serde_json::to_value(gid).unwrap(),
            "fe80:0000:0000:0000:0002:c903:0028:45c7"
        );
    }

    #[test]
    fn cm_addresses_serialize_inet_and_ib() {
        use crate::ipc::rdma::parse_ib_gid;

        let address = RdmaAddress::Inet {
            ip: "10.10.10.1".parse().unwrap(),
            port: 20049,
        };
        assert_eq!(
            serde_json::to_value(address).unwrap(),
            serde_json::json!({"kind":"inet","ip":"10.10.10.1","port":20049})
        );
        let address = RdmaAddress::Ib {
            gid: parse_ib_gid("fe80:0000:0000:0000:0000:0000:0000:0051").unwrap(),
            service_id: 0x0000_0000_0106_4e51,
            pkey: 65535,
        };
        assert_eq!(
            serde_json::to_value(address).unwrap(),
            serde_json::json!({
                "kind": "ib",
                "gid": "fe80:0000:0000:0000:0000:0000:0000:0051",
                "service_id": "0x0000000001064e51",
                "pkey": 65535,
            })
        );
    }
}

#[cfg(test)]
mod acquisition_contract_tests {
    use super::*;
    #[test]
    fn owners_and_ports_keep_their_http_shapes() {
        use crate::ipc::{rdma::parse_ib_gid, schema::ProcessId};
        for (owner, expected) in [
            (
                RdmaEndpointOwner::Kernel {
                    name: "rdma_cm".into(),
                },
                serde_json::json!({"kind":"kernel","name":"rdma_cm"}),
            ),
            (
                RdmaEndpointOwner::Unknown { pid: Some(99) },
                serde_json::json!({"kind":"unknown","pid":99}),
            ),
            (
                RdmaEndpointOwner::Process {
                    process_id: ProcessId {
                        pid: 42,
                        start_time_ticks: 7,
                    },
                },
                serde_json::json!({"kind":"process","process_id":{"pid":42,"start_time_ticks":7}}),
            ),
        ] {
            assert_eq!(serde_json::to_value(owner).unwrap(), expected);
        }
        let port = RdmaPortInfo {
            device: "mlx4_0".into(),
            port: 1,
            link_layer: Some("InfiniBand".into()),
            state: Some("ACTIVE".into()),
            lid: Some(2),
            gid: parse_ib_gid("fe80:0000:0000:0000:0002:c903:0028:45c7"),
            rate: None,
        };
        assert_eq!(
            serde_json::to_value(port).unwrap(),
            serde_json::json!({"device":"mlx4_0","port":1,"link_layer":"InfiniBand","state":"ACTIVE","lid":2,"gid":"fe80:0000:0000:0000:0002:c903:0028:45c7","rate":null})
        );
    }
}
