FROM node:25-bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip python3-venv tesseract-ocr tesseract-ocr-rus tesseract-ocr-eng \
  && ln -sf /usr/bin/python3 /usr/bin/python \
  && rm -rf /var/lib/apt/lists/*

RUN python -m venv /opt/venv

ENV PATH="/opt/venv/bin:${PATH}"

COPY package.json ./
COPY requirements.txt ./

# Strip workspaces field — only the vanilla server is deployed here
RUN node -e "const p=JSON.parse(require('fs').readFileSync('package.json','utf8')); delete p.workspaces; require('fs').writeFileSync('package.json',JSON.stringify(p,null,2));"

RUN npm install \
  && python -m pip install --no-cache-dir -r requirements.txt

COPY . .

# The Railway volume mounts at /app/data and shadows data/ at runtime.
# Keep bootstrap catalogs outside the volume so empty volumes seed correctly.
RUN mkdir -p /app/seed \
  && cp /app/data/brand-catalog.json /app/seed/brand-catalog.json \
  && cp /app/data/nomenclature-dictionary.json /app/seed/nomenclature-dictionary.json

ENV PORT=3000
ENV DATA_DIR=./data

EXPOSE 3000

CMD ["node", "src/server.js"]
