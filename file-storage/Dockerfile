FROM node:24.22.3-bookworm AS build
WORKDIR /app
ENV SHARP_IGNORE_GLOBAL_LIBVIPS=1
COPY package.json package-lock.json ./
RUN node -e "if (process.version !== 'v24.22.3') process.exit(1)" \
    && test "$(npm --version)" = '11.19.1' \
    && npm ci --include=optional
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build && npm prune --omit=dev --include=optional
RUN node --input-type=module -e "import sharp from 'sharp'; import {readFileSync} from 'node:fs'; for (const [name, version] of [['@img/sharp-linux-x64', '0.35.5'], ['@img/sharp-libvips-linux-x64', '1.3.4']]) { if (JSON.parse(readFileSync('node_modules/' + name + '/package.json', 'utf8')).version !== version) process.exit(1); } if (sharp.versions.sharp !== '0.35.5' || !sharp.versions.vips) process.exit(1);"

FROM node:24.22.3-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
RUN install -d -m 0700 -o 10501 -g 10501 \
    /var/lib/crm-files /var/lib/crm-files/tmp /var/lib/crm-files/objects
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER 10501:10501
EXPOSE 3400
ENTRYPOINT ["node", "dist/main.js"]
