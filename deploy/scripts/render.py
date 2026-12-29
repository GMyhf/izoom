#!/usr/bin/env python3
"""用 .env 渲染 deploy/ 下的 *.tmpl 到 data/etc/；缺变量直接报错。"""
import os
import platform
from pathlib import Path
from string import Template

root = Path(__file__).resolve().parents[2]
# 默认值对应正式环境；测试环境在自己的 .env 里换掉这些端口
env = {
    "INSTANCE": "izoom", "LIVEKIT_PORT": "7880", "LIVEKIT_TCP_PORT": "7881", "LIVEKIT_UDP_PORT": "7882", "RECORDER_PORT": "3180",
    "EGRESS_PORT": "7980",
    # 录制容器怎么访问宿主机：Docker Desktop 把这个名字转到宿主机的 127.0.0.1；Linux 上容器直接用宿主机的网络
    "EGRESS_HOST": "host.docker.internal" if platform.system() == "Darwin" else "127.0.0.1",
}
for line in (root / ".env").read_text().splitlines():
    line = line.strip()
    if line and not line.startswith("#"):
        key, _, value = line.partition("=")
        env[key.strip()] = value.strip()

env["ROOT"] = str(root)
names = [env["SITE_HOST"], *filter(None, [env.get("SITE_DOMAIN")]), ""]
env["SITE_ADDRESSES"] = ", ".join(f"https://{name}:{env['SITE_PORT']}" for name in names)
out = root / "data" / "etc"
out.mkdir(parents=True, exist_ok=True)
os.chmod(out, 0o700)
for tmpl in sorted((root / "deploy").glob("*/*.tmpl")):
    target = out / tmpl.name.removesuffix(".tmpl")
    text = Template(tmpl.read_text()).substitute(env)
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    print("已渲染", target.relative_to(root))
