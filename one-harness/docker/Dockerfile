# Image for runs in docker isolation (README "Docker isolation"). One container per run, removed after it.
# The one-harness code (src, models, prompts) is mounted read-only at run time; only the npm dependencies, with
# the pinned Pi version from package-lock.json, are part of the image.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg git procps python3 python-is-python3 python3-pip python3-venv \
 && curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /oh
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

CMD ["sleep", "infinity"]
