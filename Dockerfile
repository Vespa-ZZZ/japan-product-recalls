FROM apify/actor-node:22

COPY --chown=myuser package*.json ./
RUN npm ci --omit=dev --omit=optional

COPY --chown=myuser . ./

CMD npm start --silent
