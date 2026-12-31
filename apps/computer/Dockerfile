# The user's computer: Ubuntu with the knightcode-env daemon (built here from vendor/knightcode/packages/env/daemon),
# Xvfb, an XFCE desktop (panel, files, terminal), Chrome, VNC, git, gh, Node, Python with uv, document tools and ffmpeg
# (the bot's tab videos). The same image is the E2B template and the Docker computer, so it stays single-stage (E2B
# builds no multi-stage Dockerfiles). The build context is the repository root; Dockerfile.dockerignore keeps it to the
# files used below, and the daemon's files are copied one by one so its local target/ never ships.
FROM ubuntu:24.04@sha256:fe81560990fae86dc4743202b2cb4d3df98d0bcf949173cecef15ce1127ef852
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
		ca-certificates curl gnupg unzip xz-utils tar procps psmisc sudo locales tzdata gcc libc6-dev \
		xvfb xauth x11vnc xdotool imagemagick novnc \
		dbus-x11 xfwm4 xfce4-panel xfdesktop4 xfce4-settings xfce4-terminal thunar adwaita-icon-theme \
		fonts-dejavu fonts-liberation fonts-noto-cjk fonts-noto-color-emoji \
		git python3 python3-venv nodejs npm poppler-utils pandoc ffmpeg \
	&& rm -rf /var/lib/apt/lists/*
# Chrome (Ubuntu ships Chromium only as a snap, which does not run in a container).
RUN curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google.gpg \
	&& echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
		> /etc/apt/sources.list.d/google-chrome.list \
	&& curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli.gpg \
	&& echo "deb [arch=amd64 signed-by=/usr/share/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" \
		> /etc/apt/sources.list.d/github-cli.list \
	&& apt-get update && apt-get install -y --no-install-recommends google-chrome-stable gh \
	&& rm -rf /var/lib/apt/lists/* \
	&& mkdir -p /etc/opt/chrome/policies/managed \
	&& echo '{"BrowserSignin":0,"SyncDisabled":true,"PromotionsEnabled":false,"DefaultBrowserSettingEnabled":false,"MetricsReportingEnabled":false}' \
		> /etc/opt/chrome/policies/managed/knightcode.json
RUN curl -fsSL https://github.com/astral-sh/uv/releases/download/0.8.22/uv-x86_64-unknown-linux-gnu.tar.gz \
		| tar -xz -C /usr/local/bin --strip-components=1 \
	&& curl -fsSL -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.3.14/bun-linux-x64-baseline.zip \
	&& unzip -q /tmp/bun.zip -d /tmp && mv /tmp/bun-linux-x64-baseline/bun /usr/local/bin/bun && rm -rf /tmp/bun* \
	&& bun build /usr/share/novnc/core/rfb.js --outfile /usr/share/novnc/core/rfb-bundle.js --format esm --minify
# (The screen viewer loads noVNC as that one bundle: one fetch through the API instead of dozens of small modules.)

COPY vendor/knightcode/packages/env/package.json /src/env/package.json
COPY vendor/knightcode/packages/env/daemon/Cargo.toml vendor/knightcode/packages/env/daemon/Cargo.lock vendor/knightcode/packages/env/daemon/build.rs vendor/knightcode/packages/env/daemon/rust-toolchain.toml /src/env/daemon/
COPY vendor/knightcode/packages/env/daemon/src /src/env/daemon/src
COPY apps/computer/netguard/netguard.c /src/netguard.c
RUN export RUSTUP_HOME=/tmp/rustup CARGO_HOME=/tmp/cargo CARGO_BUILD_JOBS=4 \
	&& curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none --no-modify-path \
	&& cd /src/env/daemon && /tmp/cargo/bin/rustup toolchain install --profile minimal "$(sed -n 's/^channel = "\(.*\)"/\1/p' rust-toolchain.toml)" \
	&& /tmp/cargo/bin/cargo build --release --locked \
	&& install -m 755 target/release/knightcode-env /usr/local/bin/knightcode-env \
	&& gcc -shared -fPIC -O2 -Wall -o /usr/local/lib/libnetguard.so /src/netguard.c -ldl -lpthread \
	&& rm -rf /tmp/rustup /tmp/cargo /src
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
RUN echo /usr/local/lib/libnetguard.so > /etc/ld.so.preload \
	&& groupadd botshare && mkdir -p /home/shared /var/lib/kb && chgrp botshare /home/shared && chmod 2775 /home/shared

COPY packages/core/src/computers/abuse.ts /packages/core/src/computers/abuse.ts
COPY packages/core/src/computers/screen-assets.ts /packages/core/src/computers/screen-assets.ts
COPY packages/core/src/files/limits.ts /packages/core/src/files/limits.ts
COPY apps/computer/bridge /opt/computer/bridge
COPY apps/computer/desktop /opt/computer/desktop
COPY apps/computer/setup.sh /opt/computer/setup.sh
RUN sed -i 's/\r$//' /opt/computer/setup.sh /opt/computer/desktop/session.sh /opt/computer/desktop/kb-chrome \
	&& chmod 755 /opt/computer/setup.sh /opt/computer/desktop/session.sh /opt/computer/desktop/kb-chrome \
	&& ln -sf /opt/computer/desktop/kb-chrome /usr/local/bin/kb-chrome \
	&& sed -i 's#^Exec=/usr/bin/google-chrome-stable#Exec=/usr/local/bin/kb-chrome#' /usr/share/applications/google-chrome.desktop

# The bridge runs as root (it creates each bot's user and display); E2B otherwise defaults to its own user.
USER root
WORKDIR /
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["bun", "/opt/computer/bridge/server.ts"]
