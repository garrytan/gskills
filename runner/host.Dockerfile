# The host image for gskills' GBrain-install arms: gstack-evals' pinned trial image plus
# Node.js (the skills' scripts run as `node skills/...`) and links that put the tools a
# real install leaves on PATH (gbrain, gskills, under ~/.bun/bin) where the trial's
# fixed PATH finds them. Built by runner/src/image.ts; TRIAL_IMAGE is the tag that
# `gstack-evals doctor` pinned for the runner's commit in runner/pin.json.
ARG TRIAL_IMAGE
FROM ${TRIAL_IMAGE}
USER root
ADD --checksum=sha256:061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2 https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.gz /tmp/node.tar.gz
RUN tar -xzf /tmp/node.tar.gz -C /opt \
 && ln -s /opt/node-v24.22.3-linux-x64/bin/node /usr/local/bin/node \
 && rm /tmp/node.tar.gz \
 && node --version \
 && ln -s /home/agent/.bun/bin/gbrain /usr/local/bin/gbrain \
 && ln -s /home/agent/.bun/bin/gskills /usr/local/bin/gskills
ENV HOME=/home/agent LANG=C.UTF-8
WORKDIR /work
