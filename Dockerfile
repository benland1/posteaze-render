FROM node:20-slim

# ffmpeg for rendering, fonts for drawtext captions
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./

ENV TMP_DIR=/tmp/posteaze
EXPOSE 3000
CMD ["node", "server.js"]
