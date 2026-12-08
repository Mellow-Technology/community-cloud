# llama-swap with llama.cpp for Vulkan, as Models.yaml runs it on a
# Ryzen AI Max ("Strix Halo"), and Gufo beside them: an engine written
# for that chip alone, which serves the models it supports several
# times faster than llama.cpp reads a prompt (CC-102).
#
# llama-swap starts each model's server inside its own container, so
# a model served by Gufo needs Gufo in this image: Models.config.yaml
# then names `gufo serve` as that model's command, and llama-server
# stays the command for every other model.
#
# Gufo's own image is built with Nix, so everything it runs on, ROCm
# among it, is in /nix/store, and none of it depends on the
# distribution around it. Copying the store into llama-swap's Ubuntu
# image brings Gufo with it whole, without touching what llama-server
# runs on.
#
# Both are pinned by tag and digest. Raising either is a matter of
# changing its line here; the wrapper finds Gufo and its environment
# wherever the new store puts them.

ARG LLAMA_SWAP=ghcr.io/mostlygeek/llama-swap:v279-vulkan-b12973@sha256:5a85d2f7f81abc6b55c0228d87beac17b6a4fc97d0b41a7dc209b16c05661c88
ARG GUFO=ghcr.io/gufo-org/toolboxes/gufo-runtime:0.40.0@sha256:5879bce86eafb25d8fcd2e60098461487b44084f5d31fd932ebf772038e7afec

FROM ${GUFO} AS gufo

# What Gufo's image sets for it, with the store paths of this release:
# where ROCm is, its SDK, its certificates and its locales. The wrapper
# reads this rather than this file naming paths that change with every
# release.
RUN env | grep -E '^(ROCM_PATH|HIP_PLATFORM|GUFO_SDK_DIR|SSL_CERT_FILE|LOCALE_ARCHIVE|LANG|LC_ALL)=' > /tmp/gufo.env \
 && readlink -f /bin/gufo > /tmp/gufo.path

FROM ${LLAMA_SWAP}

COPY --from=gufo /nix /nix
COPY --from=gufo /tmp/gufo.env /tmp/gufo.path /opt/gufo/
COPY gufo /usr/local/bin/gufo

RUN chmod 0755 /usr/local/bin/gufo \
 && test -x "$(cat /opt/gufo/gufo.path)" \
 && gufo --version
