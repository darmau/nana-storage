# 图片/视频处理。两个阶段共用同一套依赖和模型（lib.mjs），所以容器和设备端的结果完全一致：
#   最后一个阶段 processor：Cloudflare 容器。没有外网（enableInternet: false），只通过 Processor DO 收发数据。
#                         wrangler 构建默认的最后一个阶段，BuildKit 不会构建用不到的 device 阶段。
#   device：设备端处理（apps/device），在自己的电脑上用 docker compose 运行，见 apps/device/README.md。
#           需要命名构建上下文 device-src 和 shared-src（compose.yaml 的 additional_contexts）。
# 模型和依赖只在构建时下载，都固定了版本和校验和。
#
# 构建参数 NANA_FACES=on|off（默认 on）：off 时不下载人脸模型、不做人脸识别（人物页为空）。
#   InsightFace 的预训练权重只允许非商业使用；不能接受这个条件的部署者用 off（见 NOTICE）。
#   Cloudflare 容器由 Workers Builds 的构建变量 NANA_FACES 控制（render-wrangler.mjs 写进镜像的 build_vars），
#   设备端由 compose 的环境变量控制。两边要一致，否则设备处理的照片和云端处理的照片一部分有人脸、一部分没有。
ARG NANA_FACES=on

# 人脸检测（SCRFD det_10g，约 17 MB）和识别（ArcFace w600k_r50，约 174 MB），InsightFace buffalo_l，
# 用 Immich 导出的 ONNX（固定版本）。换模型时同时改 faces.mjs 的 FACE_MODEL_VER。
FROM node:24-trixie-slim AS faces-on
RUN mkdir -m 755 /out
# HF 已迁移到 Xet 存储，resolve 会 302 到 cas-bridge.xethub.hf.co；ADD 的 --checksum 拿不到重定向后的文件，
# 三个模型都会拿到同一份 HTML（digest 全错）。改用 node 的 fetch（跟随重定向），校验和与权限仍固定、并在同一层里完成。
RUN set -e; \
    dl() { \
        node -e 'fetch(process.argv[1]).then(async (r) => { if (!r.ok) throw new Error(r.status); require("fs").writeFileSync(process.argv[2], Buffer.from(await r.arrayBuffer())); })' "$1" "$2"; \
        printf '%s  %s\n' "$3" "$2" | sha256sum -c -; \
        chmod 644 "$2"; \
    }; \
    dl "https://huggingface.co/immich-app/buffalo_l/resolve/d09715916a0778919a770c343533641e250b8699/detection/model.onnx" /out/face-det.onnx 5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91; \
    dl "https://huggingface.co/immich-app/buffalo_l/resolve/d09715916a0778919a770c343533641e250b8699/recognition/model.onnx" /out/face-rec.onnx 4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43

FROM node:24-trixie-slim AS faces-off
RUN mkdir -m 755 /out

FROM faces-${NANA_FACES} AS faces

FROM node:24-trixie-slim AS base

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libvips-tools libheif-plugin-libde265 libheif-plugin-aomdec \
      libimage-exiftool-perl libraw-bin ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# onnxruntime-node：不下载 CUDA 等额外文件，只保留目标平台（Cloudflare 是 linux/x64，Apple Silicon 上的设备端是 linux/arm64）的二进制
ARG TARGETARCH
COPY package.json package-lock.json ./
RUN ONNX_ARCH=$([ "$TARGETARCH" = "arm64" ] && echo arm64 || echo x64) \
 && ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev \
 && find node_modules/onnxruntime-node/bin -mindepth 2 -maxdepth 2 ! -path '*/linux' -exec rm -rf {} + \
 && find node_modules/onnxruntime-node/bin -mindepth 3 -maxdepth 3 ! -path "*/$ONNX_ARCH" -exec rm -rf {} + \
 && npm cache clean --force

# 模型对所有用户可读（设备端用非 root 用户运行）。目录先建好、文件用 --chmod，不能事后 chmod：
# 那样会在新的一层里把约 280 MB 的模型再存一遍，镜像变大，部署和冷启动都变慢。
RUN mkdir -m 755 /app/model
# CLIP ViT-B/32 图像塔（int8 量化，约 89 MB），用来算相似度向量。换模型时同时改 lib.mjs 的 MODEL_VER。
# 同样因为 HF 的 Xet 重定向，用 node fetch 下载（见上面 faces-on 的说明）。
RUN set -e; \
    node -e 'fetch(process.argv[1]).then(async (r) => { if (!r.ok) throw new Error(r.status); require("fs").writeFileSync(process.argv[2], Buffer.from(await r.arrayBuffer())); })' \
      "https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/d15189d7028b43f1d3e65039190477f6af591c2a/onnx/vision_model_quantized.onnx" \
      /app/model/clip-vision.onnx; \
    echo "583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299  /app/model/clip-vision.onnx" | sha256sum -c -; \
    chmod 644 /app/model/clip-vision.onnx

# 人脸模型来自上面的 faces 阶段（NANA_FACES=off 时没有文件）。
COPY --from=faces /out/ /app/model/

# 打码修复模型 LaMa（固定 512×512 输入、weight-only int8，约 62 MB，Apache-2.0），盖住的地方用周围内容补全（mask.mjs）。
# g-ronimo/lama 的 ONNX 导出：FFT 换成 matmul，CPU 上比动态尺寸版快约 1.8 倍。固定 512 输入，瓦片几何见 mask.mjs。
# 前端预览用同一份权重（apps/web/scripts/fetch-lama.mjs 下载同一个文件），换模型时两边一起改。
RUN set -e; \
    node -e 'fetch(process.argv[1]).then(async (r) => { if (!r.ok) throw new Error(r.status); require("fs").writeFileSync(process.argv[2], Buffer.from(await r.arrayBuffer())); })' \
      "https://huggingface.co/g-ronimo/lama/resolve/7be723c92809c3b52f1bc11c1c403081b5243656/lama_512_int8.onnx" \
      /app/model/lama-512-int8.onnx; \
    echo "cab19978adc306622fe37ef60d4a52103b99c98141d499c2a2366a7ed1255dbe  /app/model/lama-512-int8.onnx" | sha256sum -c -; \
    chmod 644 /app/model/lama-512-int8.onnx

COPY lib.mjs faces.mjs mask.mjs ./
ARG NANA_FACES
ENV NODE_ENV=production NANA_FACES=${NANA_FACES}
# 关掉 libheif 的安全上限（LIBHEIF_SECURITY_LIMITS=OFF，libheif ≥ 1.19.8，trixie 自带）。
# 默认 max_children_per_box=100，不少正常 HEIC（尤其是带网格 / 多个变换属性的照片）的 ipco box 子盒子会超过 100，
# 解码时报 "Security limit exceeded: Maximum number of child boxes (100) in 'ipco' box exceeded"。
# 容器本来就断网、每个任务有硬超时、超时 destroy，关掉这层解码器自己的防 DoS 上限不影响安全和成本。
ENV LIBHEIF_SECURITY_LIMITS=OFF

# ---- 设备端处理（只在本地构建）
FROM base AS device
# cloudflared：用主人自己的 Access 登录（cloudflared access login / token）。固定版本和校验和。
# cloudflared（Go）用系统证书库校验 TLS，slim 镜像里没有
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
ARG TARGETARCH
ARG CLOUDFLARED_VERSION=2026.9.1
RUN set -e; \
    case "$TARGETARCH" in \
      arm64) sum=3d97437c71848bd8df68041e12436b484a661d95073ea1937f01a845ce88faa3 ;; \
      *) TARGETARCH=amd64; sum=03f1f25d1cc93b9ad6c60569d44060bc4f17ed97075760ed8cfca4b12dcd68cc ;; \
    esac; \
    node -e 'fetch(process.argv[1]).then(async (r) => { if (!r.ok) throw new Error(r.status); require("fs").writeFileSync("/usr/local/bin/cloudflared", Buffer.from(await r.arrayBuffer())); })' \
      "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-${TARGETARCH}"; \
    echo "$sum  /usr/local/bin/cloudflared" | sha256sum -c -; \
    chmod +x /usr/local/bin/cloudflared
# 和仓库里一样的目录关系：/srv/device/*.mjs 用 ../processor/lib.mjs 引用处理代码（解析到 /app/lib.mjs 和 /app/node_modules）
RUN mkdir -p /srv/device && ln -s /app /srv/processor
COPY --from=device-src *.mjs package.json /srv/device/
# 和仓库里一样的相对路径：/srv/device/upload.mjs 用 ../../packages/shared/src/group.ts（Node 直接加载 .ts，不需要构建）；
# runner.mjs 同样直接加载 video.ts（判断视频是否 HEVC）。
COPY --from=shared-src group.ts video.ts /packages/shared/src/
COPY --from=device-src public /srv/device/public
# 设备端用非 root 用户运行：宿主文件可能是 0600（编辑器 / umask 造成的），COPY 会原样保留，node 就读不了。
# 这些源文件只有几十 KB，事后 chmod 多一层无所谓（大模型才用 --chmod 避免多存一遍）。a+rX 给文件加读、给目录加可进入。
RUN chmod -R a+rX /srv/device /packages/shared/src
WORKDIR /srv/device
# 设置和 cloudflared 的登录凭据放在 volume 里（compose.yaml），用非 root 用户运行
RUN mkdir -p /data /home/node/.cloudflared && chown node:node /data /home/node/.cloudflared
USER node
# 多个任务并行时，每个 vips 进程只用 2 个线程，避免互相抢核
ENV VIPS_CONCURRENCY=2 NANA_DATA_DIR=/data
EXPOSE 7878
STOPSIGNAL SIGTERM
CMD ["node", "main.mjs"]

# ---- Cloudflare 容器（默认构建的最后一个阶段）
FROM base AS processor
COPY server.mjs ./
EXPOSE 8080
STOPSIGNAL SIGTERM
CMD ["node", "server.mjs"]
