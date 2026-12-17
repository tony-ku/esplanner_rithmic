# Rithmic protocol files (local only)

The official Rithmic R|Protocol `.proto` files are **not included** in this repository because they are proprietary Rithmic SDK material. They are gitignored in this directory.

To run the direct (`rprotocol`) provider or the test suite:

1. Obtain the official **R | Protocol API 0.91.0.0** package from Rithmic / your broker.
2. Copy its `.proto` files (and `NOTICE_Release.Notes.txt`, if present) into this directory.
3. Keep them untracked — `.gitignore` ignores everything here except this README.

The loader reads every `.proto` file in this folder at runtime. Do not commit or redistribute these files.
