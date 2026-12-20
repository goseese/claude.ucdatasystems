-- Scanned PDFs too large to send to Claude as pictures are read with OCR in the background
-- (services/ocr.js). While that runs the file's status is 'reading' and ocr_page counts the
-- pages finished so far, for the progress shown on the project's Files tab.
ALTER TABLE project_files ADD COLUMN ocr_page INTEGER NULL;
