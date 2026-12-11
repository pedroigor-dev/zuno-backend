FROM docker:28-cli AS cli
FROM node:24-alpine
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /runner
COPY server.mjs ./
ENV NODE_ENV=production
CMD ["node", "server.mjs"]
