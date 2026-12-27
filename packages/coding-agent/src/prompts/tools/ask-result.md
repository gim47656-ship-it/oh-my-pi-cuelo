{% if interrupted %}Ask interrupted by message. Answers the user gave before it:{% else %}{% if timedOut %}No user response before the timeout: auto-submitted the form's preselected values for the unanswered fields (no user response, not user approval):{% else %}User answers:{% endif %}{% endif %}
{{json}}
{% if notes %}
Option notes:
{% for note in notes %}
- {{ note.question }}: {{ note.option }} [{{ note.name }}{% if note.value is defined %}={{ note.value | tojson }}{% endif %}]{% if note.unchosen %} (not chosen){% endif %} — {{ note.text }}
{% endfor %}
{% endif %}
