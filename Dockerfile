FROM node:20-slim

# Install ffmpeg + python3 + latest yt-dlp for YouTube/Bilibili video extraction
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg python3 curl ca-certificates \
    && curl -fSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && /usr/local/bin/yt-dlp --version \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

ENV PORT=8080
ENV YTDLP_BIN=/usr/local/bin/yt-dlp
EXPOSE 8080

CMD ["npm", "start"]
