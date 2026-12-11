-- Homework media attachments and term-based file expiry.
-- Assignment, recipient and attachment metadata remain in MySQL after expiry.
ALTER TABLE homework_assignments
  ADD COLUMN term_expires_at DATE NULL AFTER due_at,
  ADD KEY idx_homework_term_expiry (school_id, term_expires_at, status);

CREATE TABLE IF NOT EXISTS homework_attachments (
  attachment_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  assignment_id BIGINT UNSIGNED NOT NULL,
  school_id CHAR(9) NOT NULL,
  original_filename VARCHAR(255) NOT NULL,
  stored_filename VARCHAR(80) NOT NULL,
  storage_path VARCHAR(500) NOT NULL,
  mime_type VARCHAR(120) NOT NULL,
  file_size BIGINT UNSIGNED NOT NULL,
  status ENUM('available','expired') NOT NULL DEFAULT 'available',
  uploaded_by CHAR(9) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expired_at DATETIME NULL,
  PRIMARY KEY (attachment_id),
  KEY idx_homework_attachment_assignment (assignment_id, status),
  KEY idx_homework_attachment_expiry (school_id, status, assignment_id),
  CONSTRAINT fk_homework_attachment_assignment
    FOREIGN KEY (assignment_id) REFERENCES homework_assignments(assignment_id) ON DELETE CASCADE,
  CONSTRAINT fk_homework_attachment_school
    FOREIGN KEY (school_id) REFERENCES schools(school_id),
  CONSTRAINT fk_homework_attachment_teacher
    FOREIGN KEY (uploaded_by) REFERENCES teachers(teacher_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS homework_links (
  link_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  assignment_id BIGINT UNSIGNED NOT NULL,
  school_id CHAR(9) NOT NULL,
  label VARCHAR(180) NOT NULL,
  url VARCHAR(2048) NOT NULL,
  created_by CHAR(9) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (link_id),
  KEY idx_homework_link_assignment (assignment_id),
  CONSTRAINT fk_homework_link_assignment
    FOREIGN KEY (assignment_id) REFERENCES homework_assignments(assignment_id) ON DELETE CASCADE,
  CONSTRAINT fk_homework_link_school
    FOREIGN KEY (school_id) REFERENCES schools(school_id),
  CONSTRAINT fk_homework_link_teacher
    FOREIGN KEY (created_by) REFERENCES teachers(teacher_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
