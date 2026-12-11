-- CBCSchool homework and assignment foundation.
-- Additive migration. Does not alter existing parent/student permission columns.
CREATE TABLE IF NOT EXISTS homework_assignments (
  assignment_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  school_id CHAR(9) NOT NULL,
  teacher_id CHAR(9) NOT NULL,
  class_id INT NOT NULL,
  area_id INT NULL,
  title VARCHAR(180) NOT NULL,
  instructions TEXT NULL,
  issued_at DATE NOT NULL,
  due_at DATETIME NULL,
  status ENUM('draft','published','withdrawn') NOT NULL DEFAULT 'draft',
  published_at DATETIME NULL,
  withdrawn_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (assignment_id),
  KEY idx_homework_school_status (school_id, status, created_at),
  KEY idx_homework_class (class_id, status),
  KEY idx_homework_teacher (teacher_id, created_at),
  CONSTRAINT fk_homework_school FOREIGN KEY (school_id) REFERENCES schools(school_id),
  CONSTRAINT fk_homework_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id),
  CONSTRAINT fk_homework_class FOREIGN KEY (class_id) REFERENCES classes(class_id),
  CONSTRAINT fk_homework_area FOREIGN KEY (area_id) REFERENCES learning_areas(area_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS homework_recipients (
  recipient_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  assignment_id BIGINT UNSIGNED NOT NULL,
  student_id CHAR(9) NOT NULL,
  viewed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (recipient_id),
  UNIQUE KEY uq_homework_assignment_student (assignment_id, student_id),
  KEY idx_homework_recipient_student (student_id, assignment_id),
  CONSTRAINT fk_homework_recipient_assignment FOREIGN KEY (assignment_id)
    REFERENCES homework_assignments(assignment_id) ON DELETE CASCADE,
  CONSTRAINT fk_homework_recipient_student FOREIGN KEY (student_id)
    REFERENCES students(student_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
