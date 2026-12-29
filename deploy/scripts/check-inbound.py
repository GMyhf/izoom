#!/usr/bin/env python3
"""从校外探测公网入口的 TCP 端口。用法：check-inbound.py <公网IP> [端口...]

UDP 7882 不能这样测：LiveKit 不回应陌生的 STUN 请求，没有回包不代表不通，要用真实通话验证。
"""
import socket
import sys
from concurrent.futures import ThreadPoolExecutor

ip = sys.argv[1]
ports = [int(p) for p in sys.argv[2:]] or [443, 8443, 7881]


def probe(port):
    try:
        with socket.create_connection((ip, port), timeout=5):
            return f"TCP {port} 通"
    except ConnectionRefusedError:
        return f"TCP {port} 被拒绝（有设备应答，但该端口没有服务）"
    except OSError as e:
        return f"TCP {port} 不通（{type(e).__name__}）"


with ThreadPoolExecutor() as pool:
    print(*pool.map(probe, ports), sep="\n")
