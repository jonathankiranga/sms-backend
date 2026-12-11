# Homework media storage and term expiry

Homework attachment binaries are stored on the backend filesystem. MySQL stores the assignment, recipient and attachment metadata; attachment rows are retained after expiry.

## Storage directory

Set `HOMEWORK_STORAGE_DIR` to a writable directory outside the public web root and on persistent server storage. For example:

```env
HOMEWORK_STORAGE_DIR=/var/lib/cbcschool/homework
```

The backend defaults to `storage/homework` under its working directory when the variable is not set. For production, configure a persistent directory so files survive application restarts and deployments. The Node process must have read/write permissions.

## Supported uploads

Teachers can upload PDF, DOC, DOCX, JPG, JPEG, PNG, GIF, WEBP, MP3, WAV, M4A, OGG, MP4, WEBM and MOV files. The current maximum is 25 MB per file. Uploads are stored using generated filenames and are not served as public static files. Teachers can also attach one or more HTTP/HTTPS educational resource links; links remain as metadata and do not consume backend file storage.

Parents download attachments through the authenticated Parent Portal API. The backend verifies the parent/student relationship, the child's school subscription entitlement, assignment recipient membership, publication status and term expiry before returning a file.

## Term expiry

A teacher must set the term expiry date when creating a homework assignment. Attachments remain downloadable through that date. The backend cleanup runs at startup and then every 24 hours. It deletes expired attachment files from disk and changes the corresponding attachment metadata status to `expired`. Assignment, recipient and attachment metadata rows remain in MySQL. The cleanup logs the number of files processed, failures and estimated megabytes reclaimed.

The expiry job retries failed file deletions on a later run. A missing file is treated as already deleted and its metadata is marked expired.

## Deployment

The migration `scripts/20261211_homework_media_expiry.sql` must be applied after `scripts/20261211_homework_assignments.sql`. The existing migration runner is opt-in; apply migrations using the deployment's established reviewed migration procedure. No production database migration or server deployment is performed by a Git commit alone.
