#include "gv_packet.h"
#include <string.h>

namespace gv {

// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF). Small and table-free: a
// frame is at most 250 bytes and arrives at most a few times a minute.
uint16_t crc16(const uint8_t* data, size_t len) {
  uint16_t crc = 0xFFFF;
  for (size_t i = 0; i < len; i++) {
    crc ^= (uint16_t)data[i] << 8;
    for (int b = 0; b < 8; b++) crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
  }
  return crc;
}

size_t payload_size(uint8_t kind) {
  switch (kind) {
    case K_HELLO: return 0;
    case K_PAIR:  return sizeof(PairPayload);
    case K_ACK:   return sizeof(AckPayload);
    case K_NODE:  return sizeof(NodePayload);
    case K_TAG:   return sizeof(TagPayload);
    case K_PEN:   return sizeof(PenPayload);
    default:      return (size_t)-1;
  }
}

size_t build(uint8_t* out, size_t cap, Kind kind, uint32_t seq, uint16_t vbat_mv, uint16_t flags,
             const void* payload, size_t payload_len) {
  size_t total = sizeof(Header) + payload_len + 2;
  if (total > cap || payload_len != payload_size(kind)) return 0;
  Header h;
  h.magic[0] = MAGIC0; h.magic[1] = MAGIC1;
  h.ver = PROTO_VER; h.kind = kind; h.seq = seq; h.vbat_mv = vbat_mv; h.flags = flags;
  memcpy(out, &h, sizeof h);
  if (payload_len) memcpy(out + sizeof h, payload, payload_len);
  uint16_t c = crc16(out, sizeof h + payload_len);
  out[sizeof h + payload_len] = (uint8_t)(c & 0xFF);
  out[sizeof h + payload_len + 1] = (uint8_t)(c >> 8);
  return total;
}

const uint8_t* parse(const uint8_t* buf, size_t len, Header& hdr, size_t& payload_len) {
  if (len < sizeof(Header) + 2) return nullptr;
  memcpy(&hdr, buf, sizeof hdr);
  if (hdr.magic[0] != MAGIC0 || hdr.magic[1] != MAGIC1 || hdr.ver != PROTO_VER) return nullptr;
  size_t want = payload_size(hdr.kind);
  if (want == (size_t)-1 || len != sizeof(Header) + want + 2) return nullptr;
  uint16_t got = (uint16_t)buf[len - 2] | ((uint16_t)buf[len - 1] << 8);
  if (crc16(buf, len - 2) != got) return nullptr;
  payload_len = want;
  return buf + sizeof(Header);
}

}  // namespace gv
